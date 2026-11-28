import { runApp } from "@hypr/desktop/main/index.ts";
import pkg from "../package.json";
import { martingaleApp } from "./app.ts";

runApp(martingaleApp, { repo: pkg.repository, version: pkg.version, homepage: pkg.homepage });
