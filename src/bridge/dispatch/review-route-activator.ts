/**
 * Compatibility re-export for the single canonical `ReviewRouteMaterializer`.
 * New callers should import directly from `../../review-routing/materializer.js`.
 */
export {
  materializeReviewRoute as configureAndAttachReviewRoute,
  materializeReviewRoute,
  validateExistingReviewRouteForDispatch,
  type MaterializeReviewRouteInput as ConfigureAndAttachReviewRouteInput,
  type MaterializeReviewRouteResult as ConfigureAndAttachReviewRouteResult,
  type ReviewRouteMaterializerDeps as ConfigureAndAttachReviewRouteDeps,
  type ValidateExistingRouteInput,
  type ValidateExistingRouteResult,
} from "../../review-routing/materializer.js";
