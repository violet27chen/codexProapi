export function onRequestGet() {
  return new Response('ok', {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
  });
}
