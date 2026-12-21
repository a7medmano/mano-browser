import net from "node:net";

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const parts = address.split(".").map(Number);
    const [a, b, c] = parts;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (family === 6) {
    const value = address.toLowerCase();
    if (value === "::" || value === "::1" || value.startsWith("fc") ||
        value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") ||
        value.startsWith("fea") || value.startsWith("feb") || value.startsWith("ff") ||
        value.startsWith("2001:db8:") || value.startsWith("2001:10:") ||
        value.startsWith("2001:20:")) return true;
    const mapped = value.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  return true;
}

export function hostAllowed(hostname, allowedHosts) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") || net.isIP(host)) return false;
  const approvedHosts = Array.isArray(allowedHosts) ? allowedHosts : [];
  return approvedHosts.some(value => {
    const allowed = String(value || "").toLowerCase().replace(/\.$/, "");
    return allowed && (host === allowed || host.endsWith("." + allowed));
  });
}

export function standardHttpsPort(url) {
  return url.protocol === "https:" && (!url.port || url.port === "443");
}

export function validateTargetUrl(rawUrl, allowedHosts) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error("A valid absolute URL is required."); }
  if (!standardHttpsPort(url) || url.username || url.password) {
    throw new Error("Only HTTPS URLs without embedded credentials are allowed.");
  }
  if (!hostAllowed(url.hostname, allowedHosts)) {
    throw new Error("The target host is not in BROWSER_ALLOWED_HOSTS.");
  }
  url.hash = "";
  return url;
}
