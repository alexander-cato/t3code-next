import { ServerProviderSlashCommand } from "@t3tools/contracts/server";

type ClaudeArtifactKind = "design" | "slides";

const artifactKinds = {
  design: {
    label: "Design preview",
    description: "Make a self-contained HTML design in the workspace",
    hint: "what to design",
  },
  slides: {
    label: "Slide deck",
    description: "Make a self-contained HTML slide deck in the workspace",
    hint: "topic or outline",
  },
};

export function claudeArtifactCommandName(name: string): ClaudeArtifactKind | undefined {
  const bare = name.replace(/^\//u, "");
  return bare === "design" || bare === "slides" ? bare : undefined;
}

export function parseClaudeArtifactCommand(text: string) {
  const match = /^\/(design|slides)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (match === null) return undefined;
  const kind = match[1] === "design" ? "design" : "slides";
  return { kind, brief: match[2]?.trim() ?? "" } as const;
}

export function withClaudeArtifactCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const missing = (["design", "slides"] as const).filter(
    (name) => !commands.some((command) => claudeArtifactCommandName(command.name) === name),
  );
  return [
    ...commands,
    ...missing.map((name) => ({
      name,
      description: artifactKinds[name].description,
      input: { hint: artifactKinds[name].hint },
    })),
  ];
}

export const claudeArtifactLabel = (kind: ClaudeArtifactKind) => artifactKinds[kind].label;

export function portableClaudeArtifactPrompt(
  command: NonNullable<ReturnType<typeof parseClaudeArtifactCommand>>,
  filename: string,
) {
  const description =
    command.kind === "design"
      ? "a responsive HTML design preview with a clear visual hierarchy"
      : "an HTML slide deck with one section per slide, links for keyboard and touch navigation, a readable phone layout, and print styles";
  return [
    `Create ${description} in the current workspace. Save it as ${filename}.`,
    "Make it a complete standalone HTML file with inline CSS and no remote dependencies or JavaScript. Use the current workspace file tools and permission settings. If writing the file is unavailable, explain what blocked it.",
    command.brief ||
      "Use the conversation for the brief. Ask a focused question if the brief is missing.",
  ].join("\n\n");
}
