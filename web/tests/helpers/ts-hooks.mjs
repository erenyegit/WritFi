// Lets a test import the app's server modules as Next does: `@/…` paths,
// extensionless relative imports, and TypeScript that Node's own type stripping
// does not take (enums, parameter properties), compiled with the project's
// TypeScript, without type checking. Import this before any app module.
import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function locate(base) {
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    try {
      if (existsSync(c) && statSync(c).isFile()) return c;
    } catch {
      // not this one
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const hit = locate(path.join(WEB, specifier.slice(2)));
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
    }
    if (/^\.{1,2}\//.test(specifier) && context.parentURL?.startsWith("file:") && /\.tsx?$/.test(context.parentURL)) {
      const hit = locate(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      // A package subpath written without its extension, as bundlers allow ("next/server").
      if (err?.code === "ERR_MODULE_NOT_FOUND" && /^[@a-z][^:]*\/[^/]+$/.test(specifier) && !/\.[cm]?js$/.test(specifier)) {
        return nextResolve(`${specifier}.js`, context);
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && /\.tsx?$/.test(url)) {
      const file = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
        fileName: file,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          isolatedModules: true,
        },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
