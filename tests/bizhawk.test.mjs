import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { BizhawkServer, computePlayInputTimeout } from "../dist/bizhawk.js";

function createFakeBridge(port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    sock.setNoDelay(true);
    sock.setEncoding("utf8");
    let buf = "";
    const waiters = [];
    const received = [];

    sock.on("data", (chunk) => {
      buf += chunk;
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const space = raw.indexOf(" ");
        assert.ok(space > 0, `expected length-prefixed frame, got: ${JSON.stringify(raw)}`);
        const lenStr = raw.slice(0, space);
        const payload = raw.slice(space + 1);
        assert.match(lenStr, /^\d+$/, `length prefix must be base-10 digits, got: ${lenStr}`);
        assert.equal(
          Number(lenStr),
          Buffer.byteLength(payload, "utf8"),
          `byte length mismatch for payload: ${payload}`,
        );
        if (waiters.length > 0) {
          waiters.shift()(payload);
        } else {
          received.push(payload);
        }
      }
    });

    sock.once("error", reject);
    sock.once("connect", () => {
      resolve({
        sock,
        send(line) {
          sock.write(`${line}\n`);
        },
        nextFrame(timeoutMs = 2000) {
          if (received.length > 0) return Promise.resolve(received.shift());
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error("timed out waiting for frame from server")), timeoutMs);
            waiters.push((payload) => {
              clearTimeout(t);
              res(payload);
            });
          });
        },
        close() {
          return new Promise((res) => {
            if (sock.destroyed) return res();
            sock.once("close", res);
            sock.destroy();
          });
        },
      });
    });
  });
}

describe("BizhawkServer", () => {
  it("computes play_input_sequence timeout as max(base, 1000 + frames * 50)", () => {
    assert.equal(computePlayInputTimeout(0), 10000);
    assert.equal(computePlayInputTimeout(10), 10000);
    assert.equal(computePlayInputTimeout(180), 10000);
    assert.equal(computePlayInputTimeout(181), 10050);
    assert.equal(computePlayInputTimeout(600), 31000);

    const bh = new BizhawkServer({ timeoutMs: 10000 });
    assert.equal(bh.getTimeoutForCall("ping", {}), 10000);
    assert.equal(bh.getTimeoutForCall("play_input_sequence", { frames: new Array(10).fill({}) }), 10000);
    assert.equal(bh.getTimeoutForCall("play_input_sequence", { frames: new Array(300).fill({}) }), 16000);
  });

  it("frames messages with UTF-8 byte length and keeps only one command in flight", async () => {
    const bh = new BizhawkServer({ host: "127.0.0.1", port: 0, timeoutMs: 5000 });
    await bh.start();
    const { port } = bh.getAddress();
    const bridge = await createFakeBridge(port);

    try {
      // Idle poll gets NONE
      bridge.send("READY");
      assert.equal(await bridge.nextFrame(), "NONE");

      // Enqueue two commands (first includes multibyte UTF-8 to verify byteLength framing)
      const p1 = bh.call("echo", { text: "héllo" });
      const p2 = bh.call("ping");

      bridge.send("READY");
      const cmd1Raw = await bridge.nextFrame();
      const cmd1 = JSON.parse(cmd1Raw);
      assert.equal(cmd1.method, "echo");
      assert.deepEqual(cmd1.params, { text: "héllo" });

      // While cmd1 is in flight, READY must receive NONE
      bridge.send("READY");
      assert.equal(await bridge.nextFrame(), "NONE");

      // Replying with RESULT for cmd1 resolves p1 and immediately dispatches cmd2
      bridge.send(`RESULT ${JSON.stringify({ id: cmd1.id, result: "ok1" })}`);
      assert.equal(await p1, "ok1");

      const cmd2Raw = await bridge.nextFrame();
      const cmd2 = JSON.parse(cmd2Raw);
      assert.equal(cmd2.method, "ping");

      bridge.send(`RESULT ${JSON.stringify({ id: cmd2.id, result: "pong" })}`);
      assert.equal(await bridge.nextFrame(), "NONE");
      assert.equal(await p2, "pong");
    } finally {
      await bridge.close();
      bh.stop();
    }
  });

  it("caches system_id from get_info and clears it on disconnect", async () => {
    const bh = new BizhawkServer({ host: "127.0.0.1", port: 0, timeoutMs: 5000 });
    await bh.start();
    const { port } = bh.getAddress();
    const bridge = await createFakeBridge(port);

    try {
      assert.equal(bh.getSystemId(), null);
      const infoPromise = bh.call("get_info");
      bridge.send("READY");
      const cmd = JSON.parse(await bridge.nextFrame());
      bridge.send(`RESULT ${JSON.stringify({ id: cmd.id, result: { system_id: "SNES" } })}`);
      await bridge.nextFrame();
      await infoPromise;
      assert.equal(bh.getSystemId(), "SNES");

      await bridge.close();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(bh.getSystemId(), null);
    } finally {
      await bridge.close();
      bh.stop();
    }
  });
});
