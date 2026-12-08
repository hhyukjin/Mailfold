/**
 * 목록·격자 안에서 화살표 키로 움직일 다음 칸. 끝에서 멈춥니다(돌아가지 않음).
 * cols: 한 줄의 칸 수 (색 목록은 2). 키가 이동 키가 아니면 null.
 * @param {string} key @param {number} i @param {number} n @param {number} [cols]
 * @returns {number | null}
 */
export function moveIndex(key, i, n, cols = 1) {
  if (n <= 0) return null;
  const clamp = (x) => Math.max(0, Math.min(n - 1, x));
  switch (key) {
    case "ArrowDown":
      return clamp(i + cols);
    case "ArrowUp":
      return clamp(i - cols);
    case "ArrowRight":
      return clamp(i + 1);
    case "ArrowLeft":
      return clamp(i - 1);
    case "Home":
      return 0;
    case "End":
      return n - 1;
    default:
      return null;
  }
}
