// Point d'entrée de la bibliothèque vidéo du navigateur (Mediabunny, licence MPL-2.0) : lecture des MOV/MP4,
// conversion en H.264 via WebCodecs, découpe, images de la vidéo, export MP4.
export * from 'mediabunny';
import { canEncodeAudio } from 'mediabunny';

/** Safari et Firefox n'ont pas toujours d'encodeur AAC : on charge alors un encodeur logiciel (≈ 1 Mo, seulement si besoin). */
export async function ensureAac() {
  if (await canEncodeAudio('aac')) return true;
  const { registerAacEncoder } = await import('@mediabunny/aac-encoder');
  registerAacEncoder();
  return canEncodeAudio('aac');
}
