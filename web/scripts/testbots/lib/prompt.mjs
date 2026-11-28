// A line read from the terminal without showing it: for private keys and the
// passphrase, so nothing typed or pasted lands on screen, in scrollback or in
// shell history.

/** Asks on stderr and reads one hidden line from the terminal. */
export function askHidden(question) {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    return Promise.reject(new Error("A hidden prompt needs a terminal. Run this in one, or set TESTBOTS_PASSPHRASE."));
  }
  return new Promise((resolve, reject) => {
    let value = "";
    let escape = false;
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    const finish = (err) => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write("\n");
      if (err) reject(err);
      // Terminals wrap a paste in ESC[200~ … ESC[201~; the ESC is dropped below, the rest here.
      else resolve(value.replace(/\[20[01]~/g, ""));
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (escape) {
          // Skip an escape sequence through its final letter or ~.
          if (/[A-Za-z~]/.test(ch)) escape = false;
          continue;
        }
        if (ch === "\u001b") {
          escape = true;
          continue;
        }
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("Cancelled."));
        if (ch === "\u0004") return finish();
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** The passphrase: TESTBOTS_PASSPHRASE when set (a server), else asked for. */
export async function passphrase(question = "Keystore passphrase: ") {
  const fromEnv = process.env.TESTBOTS_PASSPHRASE;
  if (fromEnv) return fromEnv;
  return askHidden(question);
}
