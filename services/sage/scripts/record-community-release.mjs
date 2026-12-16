/** @file Record a verified deployment from operator-supplied JSON on stdin. */
import {readFileSync} from "node:fs";
import {resolveSageConfig} from "../lib/config.mjs";
import {createVaultClient} from "../lib/vaultClient.mjs";
import {recordDeployment} from "../lib/communityNews.mjs";

const input = JSON.parse(readFileSync(0, "utf8"));
const vault = createVaultClient(resolveSageConfig());
console.log(JSON.stringify(await recordDeployment(vault, input, "deployment-operator")));
