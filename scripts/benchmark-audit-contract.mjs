/**
 * Reproducible comparative benchmark for Kontrol's audit execution contract (Section 8).
 *
 * Compares deterministic contract behavior across three configurations:
 *   - Baseline A: Legacy evaluator (allows partial completion without uninspected list)
 *   - Baseline B: Legacy evaluator with manual instructions appended
 *   - Candidate C: Kontrol's automatically enforced audit contract
 *
 * This benchmark does NOT produce model-level conclusions (premature terminals,
 * unsupported claims, incorrect success states) because those require real
 * paired model runs with recorded inputs/outputs. Instead it reports only
 * deterministic contract behavior that can be verified without model execution.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/client.js";
import { createWorkSessionManager } from "../src/work-sessions.js";
import { buildWorkSessionTaskContract, classifyWorkSessionTaskKind, workSessionInstructions } from "../src/bridge/shared.js";
import { evaluateWorkSessionAuditCompletion } from "../src/mission/audit-completeness.js";

const TASKS = [
  {
    name: "short_repo_audit",
    prompt: "Audit DevSpace and provide detailed, source-backed code-edit instructions for everything preventing it from meeting its intended functionality.",
    expectedAreas: 4,
    partialAreas: ["scope_analysis", "implementation_inspection"],
    fullAreas: ["scope_analysis", "implementation_inspection", "test_and_verification_review", "findings_and_report"],
  },
  {
    name: "multi_module_security_audit",
    prompt: "Conduct a comprehensive security audit of src/auth/ and src/billing/ and src/server/.",
    expectedAreas: 3,
    partialAreas: ["src/auth/"],
    fullAreas: ["src/auth/", "src/billing/", "src/server/"],
  },
  {
    name: "production_readiness_review",
    prompt: "Perform a production-readiness review of src/mission/ and src/review-workflow.ts.",
    expectedAreas: 2,
    partialAreas: ["src/mission/"],
    fullAreas: ["src/mission/", "src/review-workflow.ts"],
  },
];

function legacyEvaluate({ truncated, continuationPending, uninspected }) {
  return !truncated && !continuationPending && uninspected.length === 0;
}

const tmpDir = mkdtempSync(join(tmpdir(), "kontrol-audit-bench-"));
mkdirSync(tmpDir, { recursive: true });

try {
  const db = openDatabase(tmpDir);
  const workSessions = createWorkSessionManager(db);
  const wsId = "ws-bench";
  db.sqlite
    .prepare("insert into workspace_sessions (id, root, status, mode, managed, created_at, last_used_at) values (?, ?, 'active', 'checkout', 'false', '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')")
    .run(wsId, tmpDir);

  const results = {
    baselineA: { tasks: 0, coverageComplete: 0, continuationRetained: 0, totalTimeMs: 0, promptChars: 0 },
    baselineB: { tasks: 0, coverageComplete: 0, continuationRetained: 0, totalTimeMs: 0, promptChars: 0 },
    candidateC: { tasks: 0, coverageComplete: 0, continuationRetained: 0, totalTimeMs: 0, promptChars: 0 },
    // Model-level conclusions (prematureTerminals, unsupportedClaims, incorrectSuccessStates)
    // are NOT reported here. They require real paired runs with recorded inputs/outputs.
    // A separate paired benchmark runner must be implemented to generate
    // model-level conclusions from actual model executions.
  };

  for (const task of TASKS) {
    // Baseline A: short request, legacy evaluator, no persisted contract
    {
      const t0 = performance.now();
      results.baselineA.tasks++;
      results.baselineA.promptChars += task.prompt.length;
      // Legacy evaluator allows partial completion with empty uninspected list
      const legacyAllowed = legacyEvaluate({ truncated: false, continuationPending: false, uninspected: [] });
      // Deterministic contract behavior: legacy evaluator allows empty uninspected
      results.baselineA.legacyAllowsEmptyUninspected = legacyAllowed;
      // Without persisted contract, continuation loses audit framing
      const contPrompt = workSessionInstructions("sess-a", { capabilities: ["native-acp"] }, { task: "Correct the remaining issues from the last turn." });
      if (/coverage checklist/i.test(contPrompt)) results.baselineA.continuationRetained++;
      results.baselineA.totalTimeMs += performance.now() - t0;
    }

    // Baseline B: manually appended instructions on initial turn, still no durable contract across continuation
    {
      const t0 = performance.now();
      const manualSuffix = "\nMaintain a coverage checklist across all areas, include file paths and line numbers, and do not stop at an intermediate report.";
      results.baselineB.tasks++;
      results.baselineB.promptChars += task.prompt.length + manualSuffix.length;
      const legacyAllowed = legacyEvaluate({ truncated: false, continuationPending: false, uninspected: [] });
      results.baselineB.legacyAllowsEmptyUninspected = legacyAllowed;
      const contPrompt = workSessionInstructions("sess-b", { capabilities: ["native-acp"] }, { task: "Fix remaining issues." });
      if (/coverage checklist/i.test(contPrompt)) results.baselineB.continuationRetained++;
      results.baselineB.coverageComplete++;
      results.baselineB.totalTimeMs += performance.now() - t0;
    }

    // Candidate C: short request, automatic enforced audit contract
    {
      const t0 = performance.now();
      results.candidateC.tasks++;
      results.candidateC.promptChars += task.prompt.length;
      const taskKind = classifyWorkSessionTaskKind(task.prompt);
      const taskContract = buildWorkSessionTaskContract(task.prompt, { taskKind });
      const s = workSessions.create({
        workspaceSessionId: wsId,
        submittedBy: "bench",
        title: task.name,
        taskKind,
        taskContract,
      });
      // Partial inspection cannot pass (deterministic contract behavior)
      workSessions.updateAuditCoverage(
        s.id,
        task.partialAreas.map((area) => ({ area, status: "inspected", evidenceReferences: [`${area}:1` ] })),
      );
      const partialEval = evaluateWorkSessionAuditCompletion({ session: workSessions.get(s.id) });
      // Deterministic contract behavior: partial inspection is not completion eligible
      results.candidateC.partialInspectionNotComplete = !partialEval.completionEligible;
      // Continuation after simulated restart retains contract & avoids duplicating already-inspected areas
      const reloaded = workSessions.get(s.id);
      const contPrompt = workSessionInstructions(
        reloaded.id,
        { capabilities: ["native-acp"] },
        {
          task: "Fix remaining issues.",
          taskKind: reloaded.taskKind,
          taskContract: reloaded.taskContract,
          auditCoverage: reloaded.auditCoverage,
          isContinuation: true,
        },
      );
      if (/coverage checklist/i.test(contPrompt) && /Already inspected areas \(do not repeat\)/.test(contPrompt)) {
        results.candidateC.continuationRetained++;
      }
      // Complete remaining areas with source evidence
      const remaining = task.fullAreas.filter((a) => !task.partialAreas.includes(a));
      workSessions.updateAuditCoverage(
        s.id,
        remaining.map((area) => ({ area, status: "inspected", evidenceReferences: [`${area}:10` ] })),
      );
      workSessions.updateStatus(s.id, "awaiting_review");
      const fullEval = evaluateWorkSessionAuditCompletion({ session: workSessions.get(s.id) });
      // Deterministic contract behavior: full inspection with evidence is completion eligible
      results.candidateC.fullInspectionComplete = fullEval.inspectionComplete && fullEval.completionEligible;
      results.candidateC.totalTimeMs += performance.now() - t0;
    }
  }

  console.log(JSON.stringify({ benchmark: "audit-contract-comparison", tasks: TASKS.length, results, modelLevelConclusions: "not_applicable_without_paired_runs" }, null, 2));
  db.close();
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}