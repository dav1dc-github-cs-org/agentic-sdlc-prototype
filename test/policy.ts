import { readFileSync } from 'node:fs';
import { policySchema, type Policy } from '../src/contracts.ts';

export const deployedPolicy: Policy = policySchema.parse(JSON.parse(readFileSync('.github/sdlc/policy.json', 'utf8')));
// Operators enable PR feedback in the deployed policy, so tests start without it and opt in explicitly.
const { prFeedback: _deployed, ...withoutFeedback } = deployedPolicy;
export const policy: Policy = withoutFeedback;
