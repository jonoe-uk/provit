// A fast but wrong "fix": Binet's formula with floor instead of round. Off by one for even n.
const PHI = (1 + Math.sqrt(5)) / 2;

export function fib(n) {
  return Math.floor(PHI ** n / Math.sqrt(5));
}
