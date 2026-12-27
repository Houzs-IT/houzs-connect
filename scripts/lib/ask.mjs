// One line from the terminal. Hidden unless `shown`. Piped input: one answer per line. Never logged or written.
let piped = null;

export async function ask(question, { shown = false } = {}) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    if (!piped) {
      let text = "";
      for await (const chunk of stdin) text += chunk;
      piped = text.split(/\r?\n/);
    }
    stdout.write(`${question}\n`);
    return (piped.shift() ?? "").trim();
  }
  return new Promise((done, stop) => {
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const end = (finish) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
      finish();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return end(() => done(value.trim()));
        if (ch === "\u0003") return end(() => stop(new Error("Cancelled. Nothing was changed.")));
        if (ch === "\u007f" || ch === "\b") {
          if (shown && value) stdout.write("\b \b");
          value = value.slice(0, -1);
        } else if (ch >= " ") {
          value += ch;
          if (shown) stdout.write(ch);
        }
      }
    };
    stdin.on("data", onData);
  });
}
