import type { QualificationKind } from "./qualification/runtime-receipts.js";

export declare const ALWAYS_REQUIRED_QUALIFICATION_KINDS: readonly QualificationKind[];
export declare const NATIVE_ORCHESTRATION_REQUIRED_KINDS: readonly QualificationKind[];
export declare const LEGACY_OPTIONAL_WEBUI_KINDS: readonly QualificationKind[];
export declare const CAPABILITY_TO_QUALIFICATION_KIND: ReadonlyArray<readonly [readonly string[], QualificationKind]>;
export declare const WEBUI_SUPERVISED_REQUIRED_KINDS: readonly QualificationKind[];
export declare const UNATTENDED_EXTERNAL_PROFILES: readonly string[];

export declare function isLegacyWebUiQualificationKind(kind: string): boolean;

export declare function assertConsistentOperationalProfileContract(options?: {
  deploymentProfile?: string;
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
}): void;

export declare function resolveContractRequiredQualificationKinds(options?: {
  deploymentProfile?: string;
  defaultConversationMode?: string;
  requiredCapabilities?: readonly string[];
  requireAgentMessageReceipt?: boolean;
  requirePersistentReviewLoop?: boolean;
  requireExternalReviewerRoundTrip?: boolean;
  agentDeclaresReplyResume?: boolean;
  strictDeclaration?: boolean;
}): QualificationKind[];
