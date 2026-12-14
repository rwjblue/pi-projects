#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Validate changelog formatting and release note generation"
//[MISE] depends=["setup"]

import { command } from "../../../scripts/command.ts";

command("npm", ["run", "test:release"]);
