export const MAX_FILES = 50;
export const MAX_FILE_BYTES = 300_000;
export const MAX_TOTAL_BYTES = 4_000_000;

const ALLOWED_EXTENSIONS = new Set([
  ".cs", ".csproj", ".sln", ".slnx", ".props", ".targets", ".json",
  ".xml", ".config", ".resx", ".editorconfig", ".txt", ".md"
]);

export function safeProjectPath(value) {
  const input = String(value || "").replace(/\\/g, "/");
  if (!input || input.length > 220 || input.startsWith("/") ||
      /^[a-zA-Z]:/.test(input) || input.includes("\0")) return false;
  const parts = input.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return false;
  return input.toLowerCase().endsWith(".csproj");
}

export function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) {
    throw new Error("A job requires between 1 and " + MAX_FILES + " files.");
  }
  const seen = new Set();
  let total = 0;
  const normalized = [];
  for (const file of files) {
    if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error("Invalid file entry.");
    const filePath = String(file.path || "").replace(/\\/g, "/");
    if (!filePath || filePath.length > 220 || filePath.startsWith("/") ||
        /^[a-zA-Z]:/.test(filePath) || filePath.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Unsafe project file path.");
    }
    const lower = filePath.toLowerCase();
    if (lower.split("/").some(part => part.startsWith(".git") || part === ".nuget" || part === "node_modules")) {
      throw new Error("Repository internals, package caches and node_modules are not accepted.");
    }
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) throw new Error("File extension is not allowed: " + extension);
    if (seen.has(lower)) throw new Error("Duplicate project path: " + filePath);
    seen.add(lower);
    if (typeof file.content !== "string" || file.content.includes("\0")) throw new Error("Project files must be text.");
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes < 1 || bytes > MAX_FILE_BYTES) throw new Error("Each file must be between 1 byte and " + MAX_FILE_BYTES + " bytes.");
    total += bytes;
    if (total > MAX_TOTAL_BYTES) throw new Error("The project exceeds the total file size limit.");
    normalized.push({ path:filePath, content:file.content });
  }
  return { files: normalized, totalBytes: total };
}

export function jobOperation(value) {
  return value === "dotnet-build" || value === "dotnet-test" ? value : null;
}
