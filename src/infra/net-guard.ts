/**
 * 메일 서버 주소 검사 (docs/design-accounts.md §6 보안).
 * 화면에서 넣은 서버 주소가 이 PC나 집·회사 내부망(사설 IP)을 가리키면 기본으로 막습니다.
 * 웹 UI가 "이 PC 안의 다른 서비스에 접속해 보는" 도구로 쓰이지 않게 하려는 것이고,
 * 사내 메일 서버처럼 정말 필요하면 계정마다 "내부망 서버 허용"을 켭니다.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // "이 네트워크"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // 통신사 공유 주소(CGNAT)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (클라우드 메타데이터 주소 포함)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // 예약·broadcast
] as const)
  PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const)
  PRIVATE.addSubnet(net, bits, "ipv6");

/** 사설·로컬·예약 주소이면 true. IPv4-mapped IPv6(::ffff:10.0.0.1)도 IPv4로 봅니다. */
export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return PRIVATE.check(mapped[1]!, "ipv4");
  const v = isIP(address);
  if (v === 4) return PRIVATE.check(address, "ipv4");
  if (v === 6) return PRIVATE.check(address, "ipv6");
  return true; // IP가 아니면 판단할 수 없으니 막는 쪽으로
}

export type Lookup = (host: string) => Promise<string[]>;
export const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

export interface HostCheck {
  ok: boolean;
  /** 사설망 주소라서 막혔는지 (허용 토글을 보여 줄지 화면이 판단) */
  private?: boolean;
  message?: string;
}

/** 호스트 이름을 풀어 보고, 사설망이면 allowPrivate일 때만 통과. 이름을 못 풀면 실패. */
export async function checkHost(host: string, allowPrivate: boolean, lookup: Lookup = defaultLookup): Promise<HostCheck> {
  const bare = host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(bare)) addresses = [bare];
  else {
    if (bare.toLowerCase() === "localhost" || bare.toLowerCase().endsWith(".localhost")) addresses = ["127.0.0.1"];
    else {
      try {
        addresses = await lookup(bare);
      } catch (e) {
        const code = (e as { code?: string }).code;
        return { ok: false, message: `${host}: 주소를 찾을 수 없습니다${code ? ` (${code})` : ""}. 서버 이름을 확인하세요.` };
      }
    }
  }
  if (addresses.length === 0) return { ok: false, message: `${host}: 주소를 찾을 수 없습니다. 서버 이름을 확인하세요.` };
  if (!allowPrivate && addresses.some(isPrivateAddress))
    return {
      ok: false,
      private: true,
      message: `${host}: 이 PC나 내부망(사설 IP) 주소입니다. 사내 메일 서버라면 "내부망 서버 허용"을 켜고 다시 시험하세요.`,
    };
  return { ok: true };
}
