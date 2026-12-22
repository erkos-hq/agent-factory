import assert from 'node:assert/strict';
import { Before, Given, Then, When } from '@cucumber/cucumber';
import { health, type Health } from '../../src/health.ts';

let checks: Record<string, boolean>;
let result: Health;

Before(() => {
  checks = {};
});

Given('the check {string} passes', (name: string) => {
  checks = { ...checks, [name]: true };
});
Given('the check {string} fails', (name: string) => {
  checks = { ...checks, [name]: false };
});
When('the operator asks for the health', () => {
  result = health(checks);
});
Then('the status is {string}', (status: string) => {
  assert.equal(result.status, status);
});
Then('{string} is listed as failing', (name: string) => {
  assert.ok(result.failing.includes(name));
});
