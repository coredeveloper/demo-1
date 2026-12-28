/*
 * Checks for the sign-in of the web pages: infra/sign-in.sh runs with a fake az and
 * a fake curl, so no Azure and no network. The template must write the same setting.
 * Needs bash. Run with:
 *   pnpm exec tsx scripts/checks/sign-in.check.ts
 * Exits 1 when a check fails.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let failures = 0;
function check(name: string, run: () => void) {
  try {
    run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

const ROOT = path.resolve(__dirname, "../..");
const inRoot = (file: string) => path.join(ROOT, file);
const HOST = "app-pruitthealth-demo-dev.azurewebsites.net";
const TENANT = "00000000-0000-4000-8000-00000000000a";
const WEB = "00000000-0000-4000-8000-00000000000b";
const ANY_ID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

/* ── the fake Azure ────────────────────────────────────────────────── */

type State = {
  registration: null | { redirects: string; idTokens: boolean; uri: string; passwords?: number };
  principal: string; // empty: there is none
  setting: { properties: Record<string, unknown> };
  /** So many requests for "/" still come from the server before the last change. */
  old: number;
  wasOn: boolean;
  /** What went to az and changes something. */
  changes: string[];
  commands: string[];
  fault: string;
};
const OFF = { properties: { platform: { enabled: false } } };
const fresh = (fault = "none"): State => ({
  registration: null,
  principal: "",
  setting: OFF,
  old: 0,
  wasOn: false,
  changes: [],
  commands: [],
  fault,
});

/** Runs as az and as curl. The answers of az have the form of the --query in the script. */
const FAKE = String.raw`
const fs = require("node:fs");
const file = process.env.FAKE_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const [name, ...args] = process.argv.slice(2);
const TENANT = "${TENANT}", WEB = "${WEB}", HOST = "${HOST}";
const option = (key) => args[args.indexOf(key) + 1];
const finish = (text, code = 0) => {
  fs.writeFileSync(file, JSON.stringify(state));
  if (code) process.stderr.write(text + "\n");
  else if (text) process.stdout.write(text + "\n");
  process.exitCode = code;
};
const on = () => state.setting.properties.platform.enabled === true;

function az() {
  const command = args.slice(0, args.findIndex((a) => a.startsWith("-"))).join(" ");
  state.commands.push(args.join(" "));
  const reg = state.registration;
  const line = () => [WEB, "AzureADMyOrg", reg.idTokens, false, 2, reg.uri, reg.redirects, reg.passwords ?? 0].join("|");
  if (command === "account show") return finish(TENANT);
  if (command === "resource show") return finish(HOST + " Running");
  if (command === "ad app list") return finish(reg ? line() : "");
  if (command === "ad app show") return finish(line());
  if (command === "ad sp list") return finish(state.principal);
  if (command === "rest" && option("--method") === "get") {
    const p = state.setting.properties;
    const aad = p.identityProviders?.azureActiveDirectory;
    const g = p.globalValidation ?? {};
    return finish([p.platform.enabled, aad?.registration.clientId ?? null, g.requireAuthentication ?? null,
      g.unauthenticatedClientAction ?? null, g.redirectToProvider ?? null, [...(g.excludedPaths ?? [])].sort().join(" "),
      aad?.registration.openIdIssuer ?? null, (aad?.login.loginParameters ?? []).join(" "),
      [p.identityProviders?.google, aad?.validation?.allowedAudiences?.[0], p.login?.allowedExternalRedirectUrls?.[0]].filter(Boolean).length].join("|"));
  }
  if (command === "rest" && state.fault === "no second factor") {
    state.changes.push("refused");
    return finish("ERROR: AADSTS50076: use multi-factor authentication, tenant " + TENANT, 1);
  }
  state.changes.push(command === "rest" ? "rest " + option("--method") : command);
  if (command === "ad app create") {
    state.registration = { redirects: option("--web-redirect-uris"), idTokens: option("--enable-id-token-issuance") === "true", uri: "" };
    return finish(WEB);
  }
  if (command === "ad app update") {
    Object.assign(reg, { redirects: option("--web-redirect-uris"), idTokens: option("--enable-id-token-issuance") === "true", uri: option("--identifier-uris") });
    return finish("");
  }
  if (command === "ad sp create") {
    if (state.fault === "slow Entra" && !state.commands.slice(0, -1).some((c) => c.startsWith("ad sp create"))) {
      return finish("ERROR: the appId " + WEB + " does not reference a valid application object.", 1);
    }
    state.principal = "true|false";
    return finish("");
  }
  if (command === "rest" && option("--method") === "put" && option("--body") === "@-") {
    state.wasOn = state.fault !== "never closes" && on();
    state.setting = JSON.parse(fs.readFileSync(0, "utf8"));
    state.old = state.fault === "never closes" ? 1e9 : 2;
    return finish("");
  }
  return finish("unexpected command: " + args.join(" "), 1);
}

function curl() {
  const url = args.at(-1);
  if (!url.startsWith("https://" + HOST + "/")) return finish("unexpected address " + url, 1);
  const raw = url.slice(("https://" + HOST).length);
  // Azure cleans the path before it compares it.
  const route = require("node:path").posix.normalize(decodeURIComponent(raw));
  const post = args.includes("-d");
  const bearer = args.some((a) => a.startsWith("Authorization: Bearer "));
  const answer = (status, body, target = "") => finish(body + "\n" + status + " " + target);
  if (state.old > 0 && route === "/") state.old -= 1;
  const active = state.old > 0 ? state.wasOn : on();
  const free = ["/api/messages", "/api/health"].includes(route) || (state.fault === "open finance" && route === "/financial");
  const login = "https://login.microsoftonline.com/" + TENANT + "/oauth2/v2.0/authorize?client_id=" + WEB;
  if (active && route === "/.auth/login/aad") return answer(302, "", login);
  if (active && !free) {
    if (post || state.fault === "401 for all") return answer(401, "You do not have permission to view this directory or page.");
    return answer(302, "", login);
  }
  if (active && state.fault === "token of Teams refused" && bearer) return answer(401, "");
  const changed = state.changes.length > 0;
  if (state.fault === "app down before" && !changed) return answer(502, "bad gateway");
  const signedIn = state.fault === "bot failed before" && !changed ? "failed" : "ok";
  if (route === "/api/health") return answer(200, '{"status":"ok"}');
  if (route === "/api/messages") return post ? answer(401, "unauthorized") : answer(200, '{"configured":true,"outboundAuth":"' + signedIn + '"}');
  if (route.startsWith("/api/")) return answer(400, '{"error":"no"}');
  return answer(200, "<html>a page\nwith two lines</html>");
}

if (name === "az") az();
else curl();
`;

const folder = mkdtempSync(path.join(tmpdir(), "sign-in-"));
const fake = path.join(folder, "fake.cjs");
writeFileSync(fake, FAKE);
for (const name of ["az", "curl"]) {
  writeFileSync(path.join(folder, name), `#!/usr/bin/env bash\nexec node '${fake}' ${name} "$@"\n`);
  chmodSync(path.join(folder, name), 0o755);
}

function run(state: State, ...words: string[]) {
  const file = path.join(folder, "state.json");
  writeFileSync(file, JSON.stringify({ ...state, changes: [], commands: [] }));
  const result = spawnSync("bash", [inRoot("infra/sign-in.sh"), ...words], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${folder}${path.delimiter}${process.env.PATH}`,
      FAKE_STATE: file,
      SIGN_IN_LIMIT: state.fault === "never closes" ? "1" : "30",
      SIGN_IN_STEADY: "0",
      SIGN_IN_QUIET: "0",
      SIGN_IN_PAUSE: "0",
      SIGN_IN_RETRY: "0",
    },
  });
  const output = `${result.stdout}${result.stderr}`;
  const after = JSON.parse(readFileSync(file, "utf8")) as State;
  assert.doesNotMatch(output, ANY_ID, "an ID is shown");
  assert.doesNotMatch(after.commands.join("\n"), /appsettings|BOT_|credential |--password|secret/i, "commands of az");
  return { code: result.status, output, after };
}

const isOn = (state: State) => (state.setting.properties.platform as { enabled: boolean }).enabled;

/* ── the script ────────────────────────────────────────────────────── */

check("check changes nothing and says what is there", () => {
  const { code, output, after } = run(fresh(), "check");
  assert.equal(code, 0, output);
  assert.deepEqual(after.changes, []);
  assert.match(output, /^Registration app-pruitthealth-web: missing$/m);
  assert.match(output, /^Sign-in of the web app: off$/m);
  assert.match(output, /pages open, \/api\/messages: bot is ready/);
});

check("a wrong word changes nothing", () => {
  for (const words of [[], ["delete"], ["on", "off"]]) {
    const { code, after } = run(fresh(), ...words);
    assert.equal(code, 1, words.join(" "));
    assert.deepEqual(after.commands, []);
  }
});

let switchedOn = fresh();
check("on creates the registration without a password and switches the sign-in on", () => {
  const { code, output, after } = run(fresh(), "on");
  assert.equal(code, 0, output);
  assert.deepEqual(after.changes, ["ad app create", "ad app update", "ad sp create", "rest put"]);
  const create = after.commands.find((c) => c.startsWith("ad app create"));
  for (const part of [
    "--display-name app-pruitthealth-web",
    "--sign-in-audience AzureADMyOrg",
    `--web-redirect-uris https://${HOST}/.auth/login/aad/callback`,
    "--enable-id-token-issuance true",
    "--enable-access-token-issuance false",
    "--requested-access-token-version 2",
  ]) {
    assert.ok(create?.includes(part), part);
  }
  assert.equal(after.registration?.uri, `api://${WEB}`);
  assert.match(output, /^ON\./m);
  for (const part of ["created the registration", "created the service principal", "sign-in.sh off"]) {
    assert.ok(output.includes(part), part);
  }
  assert.doesNotMatch(output, /az ad app delete/, "without the registration nobody could sign in");
  switchedOn = after;
});

check("a second on changes nothing, but tests again", () => {
  const { code, output, after } = run(switchedOn, "on");
  assert.equal(code, 0, output);
  assert.deepEqual(after.changes, []);
  assert.match(output, /This run changed nothing\./);
  assert.match(output, /^ {2}ok {6}\/ asks for the sign-in$/m);
});

check("off switches off, keeps the registration, and a second off changes nothing", () => {
  const first = run(switchedOn, "off");
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(first.after.changes, ["rest put"]);
  assert.equal(isOn(first.after), false);
  assert.deepEqual(first.after.registration, switchedOn.registration);
  const second = run(first.after, "off");
  assert.equal(second.code, 0, second.output);
  assert.deepEqual(second.after.changes, []);
});

check("if a test from outside fails, the sign-in goes off again", () => {
  for (const [fault, failed] of [
    ["token of Teams refused", "POST /api/messages reaches the app as before"],
    ["open finance", "/financial asks for the sign-in"],
  ]) {
    const { code, output, after } = run(fresh(fault), "on");
    assert.equal(code, 1, `${fault}\n${output}`);
    assert.ok(output.includes(`FAILED  ${failed}`), output);
    assert.deepEqual(after.changes.slice(-2), ["rest put", "rest put"], fault);
    assert.equal(isOn(after), false, fault);
    assert.match(output, /created the registration[\s\S]*on and off again[\s\S]*az ad app delete/);
  }
});

check("if the pages never close, the sign-in goes off again", () => {
  const { code, output, after } = run(fresh("never closes"), "on");
  assert.equal(code, 1, output);
  assert.match(output, /did not get ready/);
  assert.equal(isOn(after), false);
});

check("a sign-in that was on before stays on, even if a test fails", () => {
  const { code, output, after } = run({ ...switchedOn, fault: "open finance" }, "on");
  assert.equal(code, 2, output);
  assert.deepEqual(after.changes, []);
  assert.equal(isOn(after), true);
});

check("without the second factor only the registration is there, and the script says so", () => {
  const { code, output, after } = run(fresh("no second factor"), "on");
  assert.equal(code, 1, output);
  assert.deepEqual(after.changes, ["ad app create", "ad app update", "ad sp create", "refused"]);
  assert.match(output, /second factor/);
  assert.match(output, /created the registration/);
  assert.doesNotMatch(output, /switched the sign-in/);
});

check("a new registration that Entra does not know everywhere yet gets another try", () => {
  const { code, output } = run(fresh("slow Entra"), "on");
  assert.equal(code, 0, output);
});

check("401 for this script is right too, if the sign-in address leads to Microsoft", () => {
  const { code, output } = run(fresh("401 for all"), "on");
  assert.equal(code, 0, output);
});

check("a registration with another redirect address is not touched", () => {
  const registration = { redirects: "https://other.example/callback", idTokens: true, uri: "" };
  const { code, output, after } = run({ ...fresh(), registration, principal: "true|false" }, "on");
  assert.equal(code, 1, output);
  assert.deepEqual(after.changes, []);
});

check("wrong values of the registration and of the setting are corrected", () => {
  const state = structuredClone(switchedOn);
  state.registration!.idTokens = false;
  (state.setting.properties.globalValidation as { excludedPaths: string[] }).excludedPaths.push("/financial");
  const { code, output, after } = run(state, "on");
  assert.equal(code, 0, output);
  assert.deepEqual(after.changes, ["ad app update", "rest put"]);
  assert.deepEqual(after.setting, switchedOn.setting);
});

check("another provider, audience or redirect address is seen and removed", () => {
  const google = structuredClone(switchedOn);
  (google.setting.properties.identityProviders as Record<string, unknown>).google = { registration: { clientId: "x" } };
  const audience = structuredClone(switchedOn);
  const { azureActiveDirectory } = audience.setting.properties.identityProviders as Record<string, Record<string, unknown>>;
  azureActiveDirectory.validation = { allowedAudiences: ["https://other.example"] };
  const redirect = structuredClone(switchedOn);
  redirect.setting.properties.login = { allowedExternalRedirectUrls: ["https://other.example"] };
  for (const state of [google, audience, redirect]) {
    assert.match(run(state, "check").output, /on, but some values are different or were added/);
    const { code, output, after } = run(state, "on");
    assert.equal(code, 0, output);
    assert.deepEqual(after.changes, ["rest put"]);
    assert.deepEqual(after.setting, switchedOn.setting);
  }
});

check("a registration with a password is not used", () => {
  const registration = { ...switchedOn.registration!, passwords: 1 };
  const { code, output, after } = run({ ...fresh(), registration, principal: "true|false" }, "on");
  assert.equal(code, 1, output);
  assert.deepEqual(after.changes, []);
  assert.match(output, /check that you know its owner/);
});

check("a bot that works again after the restart is no failure", () => {
  const { code, output } = run(fresh("bot failed before"), "on");
  assert.equal(code, 0, output);
});

check("off works for an app that does not answer", () => {
  const { code, output, after } = run({ ...switchedOn, fault: "app down before" }, "off");
  assert.equal(code, 0, output);
  assert.equal(isOn(after), false);
});

check("a second on waits when the server from before still answers", () => {
  const { code, output, after } = run({ ...switchedOn, old: 6, wasOn: false }, "on");
  assert.equal(code, 0, output);
  assert.deepEqual(after.changes, []);
});

check("a refused correction does not say that the sign-in is off", () => {
  const state = structuredClone({ ...switchedOn, fault: "no second factor" });
  (state.setting.properties.globalValidation as { excludedPaths: string[] }).excludedPaths.push("/financial");
  const { code, output } = run(state, "on");
  assert.equal(code, 1, output);
  assert.match(output, /^NOT CORRECTED\. [\s\S]*The sign-in is still on/m);
  assert.doesNotMatch(output, /NOT ON/);
});

/* ── the pipeline and the template ─────────────────────────────────── */

check("the public log of the smoke test shows no message of az", () => {
  const smoke = readFileSync(inRoot(".github/workflows/azure-dev.yml"), "utf8").split("\n  smoke:")[1];
  assert.equal(smoke.match(/=\$\(azure /g)?.length, 2);
  assert.deepEqual(smoke.match(/^ +az .*/gm)?.map((line) => line.trim()), ['az "$@" 2>/dev/null && return']);
});

check("a short outage of Azure does not end the smoke test, a longer one does", () => {
  const workflow = readFileSync(inRoot(".github/workflows/azure-dev.yml"), "utf8");
  const [, step] = workflow.match(/name: Quick test of the deployed app\n +run: \|\n([\s\S]*?)\n {8}env:/) ?? [];
  assert.ok(step, "the step is missing");
  const bin = mkdtempSync(path.join(tmpdir(), "smoke-step-"));
  const write = (name: string, text: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${text}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  write("sleep", "exit 0");
  write("node", 'echo "token: $SMOKE_TOKEN"');
  write("az", `echo "az $1" >> "$CALLS"
if [[ " $DOWN " == *" $(wc -l < "$CALLS" | tr -d ' ') "* ]]; then echo "ERROR: tenant ${TENANT}" >&2; exit 1; fi
if [ "$1" = rest ]; then echo "true ${WEB}"; else echo made-up-token; fi`);
  const runStep = (down: string) => {
    const calls = path.join(bin, `calls ${down}`);
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CALLS: calls, DOWN: down };
    const result = spawnSync("bash", ["-e", "-c", step], { encoding: "utf8", env: { ...env, URL: "", GITHUB_SHA: "" } });
    const output = `${result.stdout}${result.stderr}`;
    assert.ok(!output.includes(TENANT), "a message of az is shown");
    return { code: result.status, output, calls: readFileSync(calls, "utf8").trim().split("\n").join(", ") };
  };
  for (const [down, calls] of [
    ["none", "az rest, az account"],
    ["1", "az rest, az rest, az account"],
    ["1 2", "az rest, az rest, az rest, az account"],
    ["2 3", "az rest, az account, az account, az account"],
  ]) {
    const result = runStep(down);
    assert.deepEqual([result.code, result.calls], [0, calls], result.output);
    assert.match(result.output, /^token: made-up-token$/m);
  }
  const setting = runStep("1 2 3");
  assert.deepEqual([setting.code, setting.calls], [1, "az rest, az rest, az rest"]);
  assert.match(setting.output, /^::error::Azure did not show the sign-in setting of the web app$/m);
  const token = runStep("2 3 4");
  assert.deepEqual([token.code, token.calls], [1, "az rest, az account, az account, az account"]);
  assert.match(token.output, /^::error::Entra gave no token for the web pages\./m);
});

check("the normal commands for the template leave the sign-in as it is", () => {
  const commands = readFileSync(inRoot("infra/README.md"), "utf8").split("\n").filter((line) => line.includes('"@$P"'));
  assert.equal(commands.length, 2);
  assert.doesNotMatch(commands.join("\n"), /webAuthAppId/);
});

const template = existsSync(inRoot("infra/main.json")) ? JSON.parse(readFileSync(inRoot("infra/main.json"), "utf8")) : {};

check("the template writes the same setting as the script", () => {
  const inner = template.resources.find((r: { name: string }) => r.name === "hosting").properties;
  const found = inner.template.resources.filter((r: { name: string }) => r.name.endsWith("/authsettingsV2"));
  assert.equal(found.length, 1, "resources with the setting");
  assert.equal(found[0].condition, "[not(empty(parameters('webAuthAppId')))]");
  const properties = JSON.parse(
    JSON.stringify(found[0].properties)
      .replace("[format('https://login.microsoftonline.com/{0}/v2.0', tenant().tenantId)]", `https://login.microsoftonline.com/${TENANT}/v2.0`)
      .replace("[parameters('webAuthAppId')]", WEB),
  );
  assert.deepEqual(properties.globalValidation.excludedPaths, ["/api/messages", "/api/health"]);
  assert.deepEqual(properties, switchedOn.setting.properties);

  assert.equal(template.parameters.webAuthAppId.type, "securestring");
  assert.equal(template.parameters.webAuthAppId.defaultValue, "", "works without the sign-in");
  assert.equal(inner.template.parameters.webAuthAppId.type, "securestring");
  assert.equal(inner.parameters.webAuthAppId.value, "[parameters('webAuthAppId')]");
});

check("the files in infra hold no ID except the public ones of the roles", () => {
  for (const file of ["main.json", "main.parameters.json", "README.md", "approved-resources.txt", "sign-in.sh"]) {
    const text = readFileSync(inRoot(`infra/${file}`), "utf8")
      .replace(/'Microsoft\.Authorization\/roleDefinitions', '[0-9a-f-]{36}'/g, "")
      .replaceAll("00000000-0000-0000-0000-000000000000", "");
    assert.doesNotMatch(text, ANY_ID, file);
    assert.doesNotMatch(text, /webAuthAppId"\s*:\s*\{\s*"value"\s*:\s*"[^[]/, file);
  }
});

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
