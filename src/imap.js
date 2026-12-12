/* ─────────────────────────────────────────────
 * IMAP 模块：登录发信邮箱收件箱，搜索对应 PO 的往来邮件，
 * 用于"回复式"发送 PI（写入 In-Reply-To / References 串成同一线程）。
 * 授权码与 SMTP 通用，IMAP 服务器按发件账号域名自动推断。
 * ───────────────────────────────────────────── */
const { ImapFlow } = require("imapflow");

/* 推断 IMAP 服务器候选列表（优先级：显式配置 > 已知服务商 > 自定义域名约定）。
 * smtp 可携带 imapHost / imapPort / imapSecure（自定义域名邮箱在设置里填写）。 */
function imapCandidates(user, smtp) {
  const s = smtp || {};
  const u = String(user || "").toLowerCase();
  const h = String(s.host || "").toLowerCase();
  const out = [];
  const add = (host, port, secure) => {
    if (host) out.push({ host, port: Number(port) || 993, secure: secure !== false });
  };
  if (s.imapHost) { add(s.imapHost, s.imapPort, s.imapSecure); return out; }
  if (u.includes("@gmail.com") || h.includes("gmail")) { add("imap.gmail.com", 993, true); return out; }
  if (u.includes("@yeah.net") || h.includes("yeah")) { add("imap.yeah.net", 993, true); return out; }
  if (u.includes("@163.com") || h.includes("163")) { add("imap.163.com", 993, true); return out; }
  if (u.includes("@qq.com") || h.includes("qq.com")) { add("imap.qq.com", 993, true); return out; }
  if (u.includes("@outlook") || u.includes("@hotmail") || h.includes("outlook") || h.includes("office365") || h.includes("hotmail")) { add("outlook.office365.com", 993, true); return out; }
  /* 自定义域名：常见约定 mail.<domain>、imap.<domain>（cPanel/自建邮箱常用 mail.domain） */
  const m = u.match(/@([^@]+)$/);
  const domain = m ? m[1] : "";
  if (domain) {
    add("mail." + domain, 993, true);
    add("imap." + domain, 993, true);
  }
  return out;
}

/* 建立 IMAP 连接：依次尝试候选服务器；已知服务商重试 5 次（163 等偶发限流），自定义域名候选各试 1 次。 */
async function connectImap(smtp) {
  const user = String((smtp && smtp.user) || "").trim();
  const pass = String((smtp && smtp.pass) || "");
  if (!user || !pass) throw new Error("缺少发件账号/授权码（IMAP 复用 SMTP 凭据）");
  const candidates = imapCandidates(user, smtp);
  if (candidates.length === 0) throw new Error("无法推断该邮箱的 IMAP 服务器: " + user + "（自定义域名邮箱请在邮件设置中填写 IMAP 服务器）");
  const attemptsPerHost = candidates.length === 1 ? 5 : 1;
  let lastErr = null;
  for (const imap of candidates) {
    for (let attempt = 0; attempt < attemptsPerHost; attempt++) {
      const client = new ImapFlow({
        host: imap.host,
        port: imap.port,
        secure: imap.secure,
        auth: { user, pass },
        logger: false,
        tls: { rejectUnauthorized: false },
        connectionTimeout: 30000,
        greetingTimeout: 30000
      });
      client.on("error", () => {});
      try {
        await client.connect();
        return client;
      } catch (e) {
        lastErr = e;
        if (attempt < attemptsPerHost - 1) await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
  throw new Error("IMAP 连接失败（" + candidates.map((c) => c.host).join(" / ") + "）: " + (lastErr && lastErr.message ? lastErr.message : (lastErr && lastErr.code ? lastErr.code : "未知错误")));
}

/* 去掉主题前缀 Re: / Fwd: / 回复 / 答复 等 */
function stripThreadPrefix(subject) {
  return String(subject || "").replace(/^(\s*(re|fw|fwd|回复|答复)\s*[:：]\s*)+/i, "").trim();
}

/* 回复式主题：Re: + 原主题（去重已有 Re:） */
function replySubject(subject) {
  const base = stripThreadPrefix(subject);
  return base ? "Re: " + base : "";
}

/* 在收件箱搜索主题包含 token 的邮件，返回最新一封的线程信息。
 * smtp: {user, pass, host}；token: PO 号（如 PO-2607-079）
 * 返回 { subject, messageId, inReplyTo, references }；找不到返回 null */
async function findThreadMail(smtp, token) {
  const user = String((smtp && smtp.user) || "").trim();
  const pass = String((smtp && smtp.pass) || "");
  if (!user || !pass) throw new Error("缺少发件账号/授权码（IMAP 复用 SMTP 凭据）");
  const tok = String(token || "").trim();
  if (!tok) throw new Error("缺少 PO 号");
  const client = await connectImap(smtp);
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const matches = [];
      const collect = (msg) => {
        const subj = (msg.envelope && msg.envelope.subject) || "";
        if (subj.toLowerCase().indexOf(tok.toLowerCase()) < 0) return;
        matches.push({ uid: Number(msg.uid) || 0, envelope: msg.envelope, headers: msg.headers });
      };
      /* 优先 SUBJECT 搜索（gmail/yeah 等支持）；163 等服务器 SUBJECT 搜索不可靠（返回空或抛错），回退全量过滤 */
      try {
        for await (const msg of client.fetch({ subject: tok }, { uid: true, envelope: true, headers: ["references", "in-reply-to"] })) {
          collect(msg);
        }
      } catch (e) {
        /* SUBJECT 搜索异常，走全量回退 */
      }
      if (matches.length === 0) {
        /* 全量回退：只取最近 300 封（163 等收件箱可能很大，避免全量 fetch 超时） */
        let uids = [];
        try { uids = (await client.search({ all: true })) || []; } catch (e) { uids = []; }
        const recent = Array.isArray(uids) && uids.length ? uids.slice(-300) : null;
        if (recent && recent.length) {
          for await (const msg of client.fetch(recent, { uid: true, envelope: true, headers: ["references", "in-reply-to"] })) {
            collect(msg);
          }
        }
      }
      if (matches.length === 0) return null;
      matches.sort((a, b) => b.uid - a.uid);
      const pick = matches[0];
      const messageId = (pick.envelope && pick.envelope.messageId) || "";
      const subject = (pick.envelope && pick.envelope.subject) || "";
      const inReplyTo = (pick.envelope && pick.envelope.inReplyTo) || "";
      let references = "";
      if (pick.headers && typeof pick.headers.get === "function") references = pick.headers.get("references") || "";
      if (!references && inReplyTo) references = inReplyTo;
      const refs = (references ? String(references).split(/\s+/) : [])
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((s) => s !== messageId);
      refs.push(messageId);
      return {
        subject: replySubject(subject),
        messageId: messageId,
        inReplyTo: messageId,
        references: refs.join(" ")
      };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/* 批量：一次 IMAP 连接搜索多个 PO 号，返回 Map<token, thread>。
 * 用于批量发送 PI 时避免每封都连接一次 IMAP（否则触发邮箱限流）。 */
async function findThreadMails(smtp, tokens) {
  const user = String((smtp && smtp.user) || "").trim();
  const pass = String((smtp && smtp.pass) || "");
  if (!user || !pass) throw new Error("缺少发件账号/授权码（IMAP 复用 SMTP 凭据）");
  const toks = [...new Set((tokens || []).map(t => String(t || "").trim()).filter(Boolean))];
  if (toks.length === 0) return new Map();
  const client = await connectImap(smtp);
  try {
    const lock = await client.getMailboxLock("INBOX");
    try {
      const collected = [];
      let uids = [];
      try { uids = (await client.search({ all: true })) || []; } catch (e) { uids = []; }
      const recent = Array.isArray(uids) && uids.length ? uids.slice(-300) : null;
      if (recent && recent.length) {
        for await (const msg of client.fetch(recent, { uid: true, envelope: true, headers: ["references", "in-reply-to"] })) {
          collected.push({
            uid: Number(msg.uid) || 0,
            subject: (msg.envelope && msg.envelope.subject) || "",
            messageId: (msg.envelope && msg.envelope.messageId) || "",
            inReplyTo: (msg.envelope && msg.envelope.inReplyTo) || "",
            references: (msg.headers && typeof msg.headers.get === "function") ? (msg.headers.get("references") || "") : ""
          });
        }
      }
      const result = new Map();
      for (const tok of toks) {
        const matches = collected.filter(c => c.subject.toLowerCase().indexOf(tok.toLowerCase()) >= 0);
        if (matches.length === 0) continue;
        matches.sort((a, b) => b.uid - a.uid);
        const pick = matches[0];
        const refs = (pick.references ? String(pick.references).split(/\s+/) : [])
          .map(s => s.trim()).filter(Boolean).filter(s => s !== pick.messageId);
        refs.push(pick.messageId);
        result.set(tok, {
          subject: replySubject(pick.subject),
          messageId: pick.messageId,
          inReplyTo: pick.messageId,
          references: refs.join(" ")
        });
      }
      return result;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

/* 将已发送邮件的原始报文 APPEND 到发件邮箱的"已发送"文件夹，让回复式发送在邮件客户端留痕并显示在会话线程中 */
async function appendToSent(smtp, rawMessages) {
  const raws = (rawMessages || []).filter(Boolean);
  if (raws.length === 0) return { appended: 0 };
  const client = await connectImap(smtp);
  try {
    let folders = [];
    try { folders = (await client.list()) || []; } catch (e) { folders = []; }
    const norm = (v) => String(v || "").toLowerCase();
    const bySpecial = folders.find((f) => norm(f.specialUse) === "\\sent");
    const byFlag = folders.find((f) => f.flags && (typeof f.flags.has === "function" ? f.flags.has("\\Sent") : Array.from(f.flags).some((x) => norm(x) === "\\sent")));
    const names = ["sent", "sent items", "sent mail", "[gmail]/sent mail", "已发送"];
    const byName = folders.find((f) => {
      const path = norm(f.path);
      const name = norm(f.name);
      return names.some((n) => path === n || path.endsWith("/" + n) || name === n);
    });
    const target = bySpecial || byFlag || byName;
    const sentPath = (target && target.path) || "Sent";
    let appended = 0;
    for (const raw of raws) {
      try {
        const content = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
        await client.append(sentPath, content, ["\\Seen"]);
        appended++;
      } catch (e) { /* 单封失败跳过，不影响其它 */ }
    }
    return { appended, folder: sentPath };
  } finally {
    await client.logout().catch(() => {});
  }
}

module.exports = { findThreadMail, findThreadMails, connectImap, imapCandidates, inferImap: imapCandidates, appendToSent, replySubject, stripThreadPrefix };