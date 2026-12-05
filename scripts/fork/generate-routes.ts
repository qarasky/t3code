#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot fork tool.
// fork: regenerates apps/web/src/routeTree.gen.ts the way the Vite router plugin does, without a build.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const web = NodePath.resolve(import.meta.dirname, "../../apps/web");
const fromPlugin = NodeModule.createRequire(
  NodeModule.createRequire(NodePath.join(web, "package.json")).resolve(
    "@tanstack/router-plugin/vite",
  ),
);
const { Generator, getConfig } = fromPlugin("@tanstack/router-generator");
await new Generator({ config: getConfig({ autoCodeSplitting: true }, web), root: web }).run();
console.log("generate-routes: apps/web/src/routeTree.gen.ts");
