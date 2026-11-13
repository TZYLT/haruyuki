import * as path from "node:path";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import { expandFilePath } from "@/utils/file-path";
import { read, type ToolReturnContent } from "./read";
import { validateRequiredParams } from "./validation.js";

interface ViewImageArgs {
  path: string;
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".heic",
  ".heif",
]);

function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

export async function view_image(
  args: ViewImageArgs,
): Promise<{ content: ToolReturnContent }> {
  validateRequiredParams(args, ["path"], "ViewImage");

  const userCwd = getCurrentWorkingDirectory();
  const resolvedPath = expandFilePath(args.path, userCwd);

  if (!isImageFile(resolvedPath)) {
    throw new Error(`Unsupported image file type: ${resolvedPath}`);
  }

  const result = await read({ file_path: resolvedPath });
  return { content: result.content };
}
