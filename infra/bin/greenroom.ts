#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { buildApp } from "../lib/app.js";

const app = new App();
buildApp(app);
app.synth();
