export type ExecutableSkillMetadata = {
  module: string;
  exports: string[];
  importName?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse `metadata.sloppy.executable` from skill frontmatter metadata. */
export function nestedExecutableMetadata(
  metadata: Record<string, unknown> | undefined,
): ExecutableSkillMetadata | null {
  if (!metadata) return null;
  const sloppy = isRecord(metadata.sloppy) ? metadata.sloppy : null;
  if (!sloppy) return null;
  const executable = isRecord(sloppy.executable) ? sloppy.executable : null;
  if (!executable) return null;
  if (typeof executable.module !== "string" || executable.module.trim().length === 0) {
    return null;
  }
  const exports = Array.isArray(executable.exports)
    ? executable.exports.filter((item): item is string => typeof item === "string")
    : [];
  const importName =
    typeof executable.importName === "string" &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(executable.importName)
      ? executable.importName
      : undefined;
  return {
    module: executable.module.trim(),
    exports,
    importName,
  };
}
