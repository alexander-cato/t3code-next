import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { PromptComparisonPage } from "../components/comparison/PromptComparisonPage";
import { comparisonThreadIds } from "../components/comparison/promptComparison";

export const Route = createFileRoute("/_chat/compare/$comparisonEnvironmentId")({
  validateSearch: (search: Record<string, unknown>) => ({
    threads: comparisonThreadIds(search.threads).join(","),
  }),
  component: ComparisonRoute,
});

function ComparisonRoute() {
  const { comparisonEnvironmentId } = Route.useParams();
  const { threads } = Route.useSearch();
  return (
    <PromptComparisonPage
      environmentId={EnvironmentId.make(comparisonEnvironmentId)}
      threadIds={comparisonThreadIds(threads)}
    />
  );
}
