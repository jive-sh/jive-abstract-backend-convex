import { Effect, Option } from "effect";
import * as ts from "typescript";

/** What a backend's client ships of the module `jive["backend-convex"].clientExports` names. */
export interface ClientExports {
  /** The module as its author wrote it, which gives callers its types and comments. */
  readonly source: string;
  /** The JavaScript callers run. */
  readonly js: string;
}

/** Every name a module exports, types included. */
export function exportedNames(source: string): ReadonlyArray<string> {
  const fileName = "module.ts";
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext);
  const checker = ts.createProgram([fileName], options, { ...ts.createCompilerHost(options), getSourceFile: () => file }).getTypeChecker();
  return Option.match(Option.fromUndefinedOr(checker.getSymbolAtLocation(file)), {
    // A file with no import or export is a script, not a module.
    onNone: () => [],
    onSome: (module) => checker.getExportsOfModule(module).map(({ name }) => name),
  });
}

function importedModules(source: string): ReadonlyArray<string> {
  const { importedFiles, referencedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true);
  return [...importedFiles, ...referencedFiles, ...typeReferenceDirectives].map(({ fileName }) => fileName);
}

/**
 * Prepares a backend's own module for its client, whose index has `export *` from it. Refuses what would reach callers
 * broken or not at all: an import, since the module is published without the files and packages around it, and an export
 * that `export *` leaves out without a word.
 */
export function prepareClientExports(input: {
  /** The module's path in the backend, for messages. */
  readonly path: string;
  readonly source: string;
  /** The names the client's index exports itself. */
  readonly namesTaken: ReadonlyArray<string>;
}): Effect.Effect<ClientExports, string> {
  const { path, source, namesTaken } = input;
  const compiled = ts.transpileModule(source, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true },
  });
  const syntaxErrors = Option.getOrElse(Option.fromUndefinedOr(compiled.diagnostics), () => []);
  if (syntaxErrors.length > 0) {
    const host = { getCurrentDirectory: () => "", getCanonicalFileName: (name: string) => name, getNewLine: () => "\n" };
    return Effect.fail(`${path} is not valid TypeScript:\n${ts.formatDiagnostics(syntaxErrors, host).trimEnd()}`);
  }

  const names = exportedNames(source);
  const problems = [
    ...importedModules(source).map((module) => `${path} imports "${module}", but the client ships it alone: declare what it needs in it`),
    ...(names.length === 0 ? [`${path} exports nothing`] : []),
    ...(names.includes(ts.InternalSymbolName.Default) ? [`${path} has a default export, which the client can't pass on: give it a name`] : []),
    ...names.filter((name) => namesTaken.includes(name)).map((name) => `${path} exports ${name}, which is the client's own: give it another name`),
  ];
  return problems.length > 0 ? Effect.fail(problems.join("\n")) : Effect.succeed({ source, js: compiled.outputText });
}
