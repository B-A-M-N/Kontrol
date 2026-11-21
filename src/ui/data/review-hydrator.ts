/**
 * Review diff hydration — loads the exact submission patch, file list,
 * line counts, and checkpoint coverage from get_review_submission, surfacing
 * a visible notice with Retry action on failure.
 */
import { workSessionViews } from "../session-views.js";
import type { ReviewSubmissionView } from "../session-view-types.js";
import { callServerToolChecked, getStructuredContent } from "../server-tool-call.js";
import { getHydrationHost } from "./hydration-host.js";

export async function fetchReviewDiff(sessionId: string, submissionId: string): Promise<void> {
  const host = getHydrationHost();
  if (!host.getApp()) return;
  try {
    const result = await callServerToolChecked({
      name: "get_review_submission",
      arguments: { sessionId, submissionId },
    });
    const content = getStructuredContent<{
      submissionId: string;
      patch: string;
      additions: number;
      removals: number;
      files: ReviewSubmissionView["files"];
      coverage?: ReviewSubmissionView["coverage"];
    }>(result);
    if (!content?.patch) {
      const view = workSessionViews.get(sessionId);
      if (view) {
        view.notice = {
          tone: "warning",
          message: "Review details could not be loaded.",
          action: {
            label: "Retry",
            run: () => {
              view.notice = { tone: "info", message: "Retrying review details…" };
              host.scheduleRender();
              void fetchReviewDiff(sessionId, submissionId);
            },
          },
        };
        host.scheduleRender();
      }
      return;
    }
    const view = workSessionViews.get(sessionId);
    if (view && content) {
      const sub = view.submissions.get(submissionId);
      if (sub) {
        sub.patch = content.patch;
        sub.additions = content.additions;
        sub.removals = content.removals;
        sub.files = content.files ?? [];
        sub.coverage = content.coverage;
        host.render();
      }
    }
  } catch (error) {
    const view = workSessionViews.get(sessionId);
    if (view) {
      view.notice = {
        tone: "error",
        message: `Review details could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
        action: {
          label: "Retry",
          run: () => {
            view.notice = { tone: "info", message: "Retrying review details…" };
            host.scheduleRender();
            void fetchReviewDiff(sessionId, submissionId);
          },
        },
      };
      host.scheduleRender();
    }
  }
}
