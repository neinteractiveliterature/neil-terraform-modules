// Redeploys an app when one of its SSM parameters changes. No dependencies beyond what the Lambda runtime includes, so
// that the module needs no build step.
import { createSign } from "node:crypto";

/** A short-lived token that identifies the GitHub App itself */
export function appJwt(appId, privateKey, now = Date.now()) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const issued = Math.floor(now / 1000) - 60; // allow for clock drift
  const body = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: issued, exp: issued + 600, iss: appId })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(privateKey, "base64url")}`;
}

export function findTarget(targets, parameterName) {
  return Object.entries(targets).find(([prefix]) => parameterName.startsWith(prefix))?.[1];
}

async function github(fetch, token, method, path, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "redeploy-on-ssm-change",
      "x-github-api-version": "2022-11-28",
    },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} failed with ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

/** Runs the workflow on the given ref, or else on the latest release */
export async function redeploy({ fetch, appId, privateKey, repository, workflow, ref, inputs }) {
  const jwt = appJwt(appId, privateKey);
  const installation = await github(fetch, jwt, "GET", `/repos/${repository}/installation`);
  const { token } = await github(fetch, jwt, "POST", `/app/installations/${installation.id}/access_tokens`, {
    repositories: [repository.split("/")[1]],
    permissions: { actions: "write", contents: "read" },
  });
  const target = ref ?? (await github(fetch, token, "GET", `/repos/${repository}/releases/latest`)).tag_name;
  await github(fetch, token, "POST", `/repos/${repository}/actions/workflows/${workflow}/dispatches`, {
    ref: target,
    inputs,
  });
  return target;
}

async function updateService(input) {
  const { ECSClient, UpdateServiceCommand } = await import("@aws-sdk/client-ecs");
  await new ECSClient({}).send(new UpdateServiceCommand(input));
}

/** Replaces the services' tasks, which keep their current task definitions */
export async function redeployServices({ updateService, cluster, services }) {
  await Promise.all(services.map((service) => updateService({ cluster, service, forceNewDeployment: true })));
}

async function readParameter(name) {
  const { SSMClient, GetParameterCommand } = await import("@aws-sdk/client-ssm");
  const { Parameter } = await new SSMClient({}).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  return Parameter.Value;
}

/** Builds the handler from what it talks to, so that tests can stand in for AWS and GitHub */
export function createHandler({ env, fetch, readParameter, updateService }) {
  return async (event) => {
    const name = event.detail.name;
    const target = findTarget(JSON.parse(env.TARGETS), name);
    if (!target) return;

    if (target.ecs) {
      await redeployServices({ updateService, ...target.ecs });
      console.log(`${name} changed: redeployed ${target.ecs.services.join(", ")} in ${target.ecs.cluster}`);
      return;
    }

    const { repository, workflow, ref, inputs } = target.github_workflow;
    const tag = await redeploy({
      fetch,
      appId: env.GITHUB_APP_ID,
      privateKey: await readParameter(env.PRIVATE_KEY_PARAMETER_NAME),
      repository,
      workflow,
      ref: ref ?? undefined,
      inputs,
    });
    console.log(`${name} changed: started ${workflow} for ${repository} at ${tag}`);
  };
}

export const handler = createHandler({ env: process.env, fetch, readParameter, updateService });
