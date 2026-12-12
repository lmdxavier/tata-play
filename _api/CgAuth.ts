// CrazyGames 用户 token 验签（平台专用，换平台换掉这个文件，docs\平台适配.md「CrazyGames 专用清单」）。
// 官方：token = RS256 JWT，公钥 https://sdk.crazygames.com/publicKey.json（{ publicKey: PEM }），可能会换 → 验不过时重新取一次再验。
// payload：userId / gameId / username / profilePictureUrl / iat / exp。我们只用 username 给房间里的对方显示（userId 以后接账号时用）。
let keyP: Promise<CryptoKey | null> | null = null;
function b64u(s: string): Uint8Array { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
/** 取公钥（最多等 3 秒，取不到进房照常、只是不显示平台名） */
async function loadKey(): Promise<CryptoKey | null> {
  try {
    const r = await fetch('https://sdk.crazygames.com/publicKey.json', { signal: AbortSignal.timeout(3000) }); const j = await r.json() as { publicKey?: string };
    const pem = String(j.publicKey || '').replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''); if (!pem) return null;
    return await crypto.subtle.importKey('spki', b64u(pem.replace(/\+/g, '-').replace(/\//g, '_')), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  } catch (e) { return null; }
}
export interface CgUser { userId: string; username: string; pic: string }
const NAME = /^[A-Za-z0-9._]{2,24}$/;
/** 验签通过且没过期 → 用户；否则 null（不抛错）。now 用秒 */
export async function cgVerify(tok: string, now = Math.floor(Date.now() / 1000)): Promise<CgUser | null> {
  if (!tok || tok.length > 4096) return null;
  const pt = tok.split('.'); if (pt.length !== 3) return null;
  let head: any, pay: any; try { head = JSON.parse(new TextDecoder().decode(b64u(pt[0]))); pay = JSON.parse(new TextDecoder().decode(b64u(pt[1]))); } catch (e) { return null; }
  if (!head || head.alg !== 'RS256' || !pay) return null;
  const data = new TextEncoder().encode(pt[0] + '.' + pt[1]), sig = b64u(pt[2]);
  for (let pass = 0; pass < 2; pass++) {
    if (!keyP || pass === 1) keyP = loadKey();
    const k = await keyP; if (!k) { keyP = null; return null; }   // 取不到公钥不再重试（最多等 3 秒）
    let ok = false; try { ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', k, sig, data); } catch (e) { ok = false; }
    if (!ok) continue;
    if (typeof pay.exp === 'number' && pay.exp < now - 60) return null;
    const username = String(pay.username || ''); if (!NAME.test(username)) return null;
    return { userId: String(pay.userId || ''), username, pic: String(pay.profilePictureUrl || '') };
  }
  return null;
}
