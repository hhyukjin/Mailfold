/**
 * 화면에서 계정을 추가할 때 고르는 메일 서비스 프리셋 (docs/design-accounts.md §4.2).
 * 호스트·포트·보안·로그인 규칙을 채워 줄 뿐이고, 저장 전에 연결 테스트로 실제 서버에서 확인합니다.
 * 값은 각 서비스의 공개 안내 기준이며, 바뀌었으면 "직접 입력"으로 고칠 수 있습니다.
 */
import type { AccountProfile } from "../core/types.js";

export type Security = "tls" | "starttls";

export interface ServerSetting {
  host: string;
  port: number;
  security: Security;
}

export interface Preset {
  id: string;
  label: string;
  profile: AccountProfile;
  imap: ServerSetting;
  smtp: ServerSetting;
  /** 로그인 아이디 기본값: 이메일 전체 또는 @ 앞부분 */
  login: "email" | "localpart";
  /** 앱 비밀번호를 만드는 곳 안내 (화면에 그대로 보여 줌) */
  help: string;
  /** 연결이 안 될 수 있다는 미리 안내 (있으면 화면에 경고로) */
  caution?: string;
}

export const PRESETS: readonly Preset[] = [
  {
    id: "gmail",
    label: "Gmail",
    profile: "gmail",
    imap: { host: "imap.gmail.com", port: 993, security: "tls" },
    smtp: { host: "smtp.gmail.com", port: 465, security: "tls" },
    login: "email",
    help: "Google 계정에 2단계 인증을 켜고 '앱 비밀번호'(16자리)를 만들어 넣으세요: myaccount.google.com/apppasswords",
  },
  {
    id: "naver",
    label: "네이버",
    profile: "naver",
    imap: { host: "imap.naver.com", port: 993, security: "tls" },
    smtp: { host: "smtp.naver.com", port: 465, security: "tls" },
    login: "localpart",
    help: "네이버 메일 > 환경설정 > POP3/IMAP 설정에서 IMAP/SMTP 사용을 켜세요. 2단계 인증을 쓰면 애플리케이션 비밀번호를 넣으세요.",
  },
  {
    id: "daum",
    label: "다음",
    profile: "generic",
    imap: { host: "imap.daum.net", port: 993, security: "tls" },
    smtp: { host: "smtp.daum.net", port: 465, security: "tls" },
    login: "localpart",
    help: "다음 메일 > 환경설정 > IMAP/POP3에서 IMAP 사용을 켜세요. 2단계 인증을 쓰면 카카오 계정의 앱 비밀번호를 넣으세요.",
  },
  {
    id: "kakao",
    label: "카카오메일",
    profile: "generic",
    imap: { host: "imap.kakao.com", port: 993, security: "tls" },
    smtp: { host: "smtp.kakao.com", port: 465, security: "tls" },
    login: "email",
    help: "카카오메일 > 환경설정 > IMAP/POP3에서 IMAP 사용을 켜고, 카카오 계정의 앱 비밀번호를 만들어 넣으세요.",
  },
  {
    id: "icloud",
    label: "iCloud",
    profile: "generic",
    imap: { host: "imap.mail.me.com", port: 993, security: "tls" },
    smtp: { host: "smtp.mail.me.com", port: 587, security: "starttls" },
    login: "email",
    help: "Apple 계정(account.apple.com) > 로그인 및 보안 > 앱 암호에서 만든 암호를 넣으세요. 일반 Apple 계정 암호로는 안 됩니다.",
  },
  {
    id: "outlook",
    label: "Outlook",
    profile: "generic",
    imap: { host: "outlook.office365.com", port: 993, security: "tls" },
    smtp: { host: "smtp-mail.outlook.com", port: 587, security: "starttls" },
    login: "email",
    help: "Microsoft 계정 > 보안 > 고급 보안 옵션에서 앱 비밀번호를 만들어 넣으세요.",
    caution: "Outlook.com·Microsoft 365는 앱 비밀번호(기본 인증) 로그인을 막았을 수 있습니다. 연결 테스트가 실패하면 지금 Mailfold로는 연결할 수 없습니다(OAuth 로그인 미지원).",
  },
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}

/** 계정 ID 앞부분으로 쓸 이름: 프리셋 id, 직접 입력은 "mail" */
export function idPrefixFor(preset: string): string {
  return presetById(preset) ? preset : "mail";
}
