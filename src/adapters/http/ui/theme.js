// 화면 밝기(자동·라이트·다크)를 그리기 전에 정합니다. CSP 때문에 inline script 대신 파일로 둡니다.
try {
  const t = localStorage.getItem("mailfold.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {
  /* 저장소를 못 쓰면 OS 설정을 따름 */
}
