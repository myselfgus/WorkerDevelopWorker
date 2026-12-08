import { HttpError } from "./http";

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

export function requireSlug(value: unknown, label = "slug"): string {
  if (typeof value !== "string" || !SLUG.test(value)) {
    throw new HttpError(400, `${label} must be 3-64 lowercase letters, digits, or hyphens`);
  }
  return value;
}

export function safeRelativePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 1024) {
    throw new HttpError(400, "A relative path is required");
  }
  const path = value.replace(/^\/+/, "");
  if (!path || path.includes("\0") || path.split("/").some((part) => part === "..")) {
    throw new HttpError(400, "Unsafe path");
  }
  return path;
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}
