import assert from "node:assert/strict";
import test from "node:test";
import {
  debugAccess,
  messageActions,
} from "../src/features/conversation/permissions.ts";
const other = { from: "bob" };
test("sudo debug needs an authorized toggle and stops when either global sudo grant is revoked", () => {
  const permissions = ["r:message.read"];
  const globalPermissions = ["x:command.sudo"];
  const globalCommands = [{ name: "/sudo" }];
  assert.equal(
    debugAccess(permissions, false, globalPermissions, globalCommands),
    false,
  );
  assert.equal(
    debugAccess(permissions, true, globalPermissions, globalCommands),
    true,
  );
  assert.equal(debugAccess(permissions, true, [], globalCommands), false);
  assert.equal(debugAccess(permissions, true, globalPermissions, []), false);
  assert.equal(debugAccess(["r:message.metadata"], false, [], []), true);
});
test("read-only access never exposes mutating controls", () => {
  assert.deepEqual(messageActions(other, "alice", ["r:message.read"]), {
    react: false,
    reply: false,
    edit: false,
    retract: false,
  });
});

test("actions follow their scoped resource grants", () => {
  assert.deepEqual(
    messageActions(other, "alice", [
      "w:message.react",
      "w:message.create",
      "w:message.retract.any",
    ]),
    { react: true, reply: true, edit: false, retract: true },
  );
});

test("own retraction cannot delete another author; any-message grants can", () => {
  assert.equal(
    messageActions(other, "alice", ["w:message.retract.own"]).retract,
    false,
  );
  assert.equal(
    messageActions(other, "bob", ["w:message.retract.own"]).retract,
    true,
  );
  assert.equal(
    messageActions(other, "alice", ["w:message.retract.any"]).retract,
    true,
  );
});

test("editing distinguishes own and any-message grants", () => {
  const permission = ["w:message.edit.own"];
  assert.equal(messageActions(other, "bob", permission).edit, true);
  assert.equal(messageActions(other, "alice", permission).edit, false);
  assert.equal(messageActions(other, "bob", []).edit, false);
  assert.equal(
    messageActions(other, "alice", ["w:message.edit.any"]).edit,
    true,
  );
  assert.equal(
    messageActions(other, "alice", ["w:message.retract.any"]).edit,
    false,
  );
});
