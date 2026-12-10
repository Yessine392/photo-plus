// Copie le moteur Capacitor (fichier unique) dans www/ : l'écran de l'appli n'a besoin d'aucun outil de build.
import { copyFileSync } from 'node:fs';
copyFileSync(new URL('../node_modules/@capacitor/core/dist/capacitor.js', import.meta.url), new URL('../www/capacitor.js', import.meta.url));
console.log('www/capacitor.js prêt');
