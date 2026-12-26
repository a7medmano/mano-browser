export const MAX_FILES = 50;
export const MAX_FILE_BYTES = 300_000;
export const MAX_TOTAL_BYTES = 4_000_000;

const EXTENSIONS_BY_LANGUAGE = {
  dotnet: new Set([
    ".cs", ".csproj", ".sln", ".slnx", ".props", ".targets", ".json",
    ".xml", ".config", ".resx", ".editorconfig", ".txt", ".md"
  ]),
  node: new Set([".js", ".mjs", ".cjs", ".ts", ".json", ".txt", ".md"]),
  python: new Set([".py", ".txt", ".md", ".cfg", ".toml", ".ini", ".json"]),
  java: new Set([".java", ".xml", ".json", ".txt", ".md", ".properties", ".gradle", ".kts"])
};

const PROJECT_FILES = {
  dotnet: /[^/]+\.csproj$/,
  node: /^package\.json$/,
  python: /^(requirements\.txt|pyproject\.toml)$/,
  java: /^pom\.xml$/
};

export function languageOf(operation) {
  const name = String(operation || "");
  const index = name.indexOf("-");
  if (index < 1) return null;
  const language = name.slice(0, index);
  return Object.prototype.hasOwnProperty.call(EXTENSIONS_BY_LANGUAGE, language) ? language : null;
}

export function safeProjectPath(value, language = "dotnet") {
  const input = String(value || "").replace(/\\/g, "/");
  if (!input || input.length > 220 || input.startsWith("/") ||
      /^[a-zA-Z]:/.test(input) || input.includes("\0")) return false;
  const parts = input.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return false;
  const pattern = PROJECT_FILES[language];
  return Boolean(pattern && pattern.test(input.toLowerCase()));
}

export function normalizeFiles(files, language = "dotnet") {
  const allowedExtensions = EXTENSIONS_BY_LANGUAGE[language] || EXTENSIONS_BY_LANGUAGE.dotnet;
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
    const parts = lower.split("/");
    const protectedPath = parts.some(part =>
      part === ".env" || part.startsWith(".env.") ||
      part === ".npmrc" || part === ".pypirc" || part === "nuget.config" ||
      part === "credentials" || part.startsWith("credentials.") ||
      part === "secret" || part === "secrets" || part.startsWith("secret.") || part.startsWith("secrets.") ||
      part === "id_rsa" || part === "id_ed25519" ||
      (part.startsWith("appsettings.") && part.endsWith(".json")) ||
      [".pem", ".key", ".pfx", ".p12", ".tfstate"].some(ext => part.endsWith(ext))
    );
    if (protectedPath) throw new Error("Sensitive configuration and credential files are not accepted.");
    if (parts.some(part => part.startsWith(".git") || part === ".nuget" || part === "node_modules")) {
      throw new Error("Repository internals, package caches and node_modules are not accepted.");
    }
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    if (!allowedExtensions.has(extension)) throw new Error("File extension is not allowed for " + language + ": " + extension);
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

const OPERATIONS = new Set([
  "dotnet-build", "dotnet-test",
  "node-build", "node-test",
  "python-build", "python-test",
  "java-build", "java-test"
]);

export function jobOperation(value) {
  return OPERATIONS.has(value) ? value : null;
}
