# PhotoRanger

Rangement de photos **100 % local** pour votre téléphone, avec **recherche naturelle en français**.

## Confidentialité

- Aucun serveur, aucun compte, aucun envoi : tout le traitement se fait dans votre navigateur.
- Les photos sont stockées dans IndexedDB, sur votre appareil uniquement.
- Le code ne contient aucun appel réseau (vous pouvez le vérifier).

## Fonctionnalités

- **Import par lots** depuis votre galerie Android (JPEG, PNG, WebP, GIF).
- **Recherche naturelle** : « plage été 2023 », « captures d'écran bleu », « la plage avec papa en 2023 », « il y a 2 ans »… L'app comprend les dates, saisons, couleurs, formats et vos mots-clés.
- **Grand tri** : sessions par balayage (droite = garder, gauche = supprimer), avec pose de mots-clés.
- **Statistiques** : par année, captures d'écran, stockage utilisé.
- **PWA** : installable sur l'écran d'accueil, fonctionne hors ligne (service worker).

## Installation sur Android

1. Publiez ce dépôt avec **GitHub Pages** (Settings → Pages → branche `main`, dossier `/root`).
2. Ouvrez l'URL Pages dans Chrome sur votre téléphone.
3. Menu ⋮ → « Ajouter à l'écran d'accueil ».

## Limites connues

- Les vidéos ne sont pas gérées.
- L'app ne peut pas supprimer des photos dans la galerie Android : elle gère ses copies et vous guide.
- Vider les données du navigateur efface les photos importées : gardez vos originaux.
