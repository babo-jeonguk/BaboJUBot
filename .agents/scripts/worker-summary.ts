// opencode reports a file in its system's form (Windows: C:\…\src\a.ts), so the working folder is taken off by the
// system's path rules, not by a "/" prefix.
import path from "node:path";

export function shownPath(
  file: string,
  folder: string,
  paths: path.PlatformPath = path
): string {
  const relative = paths.isAbsolute(file) ? paths.relative(folder, file) : file;
  // relative() answers with `..` for a path above or beside the folder and with an absolute path for another drive.
  const outside =
    relative === ".." ||
    relative.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(relative);
  if (outside) return file;
  if (relative === "") return ".";
  return relative.split(paths.sep).join("/");
}
