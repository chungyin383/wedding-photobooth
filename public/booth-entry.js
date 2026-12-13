const sharePrefix = '#download=';
if (location.hash.startsWith(sharePrefix)) {
  const {showGuestPhoto} = await import('./guest-photo.js?v=2');
  await showGuestPhoto(location.hash.slice(sharePrefix.length));
} else {
  await import('./booth.js?v=2');
}
