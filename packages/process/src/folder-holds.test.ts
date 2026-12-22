import path from "node:path";
import { expect, it } from "vitest";
import { folderHolds } from "./folder-holds.ts";

it.each<{
  case: string;
  paths: path.PlatformPath;
  place: string;
  held: boolean;
}>([
  { case: "the folder itself", paths: path.posix, place: "/a/b", held: true },
  { case: "a file inside", paths: path.posix, place: "/a/b/c", held: true },
  {
    case: "an inside name that starts with two dots",
    paths: path.posix,
    place: "/a/b/..cache",
    held: true,
  },
  { case: "the parent", paths: path.posix, place: "/a", held: false },
  { case: "a sibling", paths: path.posix, place: "/a/x", held: false },
  {
    case: "a sibling whose name starts with the folder's",
    paths: path.posix,
    place: "/a/bc",
    held: false,
  },
  {
    case: "a place reached by climbing out",
    paths: path.posix,
    place: "/a/b/../x",
    held: false,
  },
  {
    case: "an inside name that starts with two dots on Windows",
    paths: path.win32,
    place: "C:\\a\\b\\..cache",
    held: true,
  },
  {
    case: "another drive on Windows",
    paths: path.win32,
    place: "D:\\a\\b",
    held: false,
  },
])("tells $case as held: $held", ({ paths, place, held }) => {
  const folder = paths === path.win32 ? "C:\\a\\b" : "/a/b";
  expect(folderHolds(folder, place, paths)).toBe(held);
});
