# PixelGuard pour Android et iPhone : spec courte

## Le besoin

Sauvegarder les photos et vidéos du téléphone sur le PC, sans câble, sans ADB, sans cloud et sans compte. Tout se règle depuis le téléphone, le PC n'a qu'à être allumé.

Choix faits le 25/11/2026 :

- PC fixe Windows, souvent allumé, sur le même Wi-Fi que le téléphone
- appli publique et open source, comme PixelGuard
- sauvegarde lancée à la main (j'ouvre l'appli, j'appuie)
- albums choisis une fois (Camera, WhatsApp, captures...), l'appli s'en souvient
- dossier fixe sur le PC, rangé en sous-dossiers par mois comme PixelGuard
- après une copie vérifiée, l'appli propose de libérer de la place sur le téléphone
- rien à installer sur le PC : un dossier partagé Windows (SMB) suffit
- en Wi-Fi, SMB va aussi vite que le reste, c'est le Wi-Fi qui plafonne

## Côté PC

Un dossier partagé Windows, à créer une fois. L'appli donne une ligne à coller dans Terminal (admin) : elle crée `Images\PixelGuard` (le même dossier que PixelGuard en USB), le partage pour le compte courant et ouvre le partage de fichiers sur le réseau privé seulement. Ça se fait aussi à la main (clic droit sur le dossier › Propriétés › Partage). L'appli s'y connecte avec le compte Windows (pour un compte Microsoft : l'e-mail et son mot de passe, pas le PIN).

## Côté téléphone

Appli Expo (React Native), Android et iPhone, mêmes écrans et même JS.

Une interface sombre, une seule action principale, en français ou en anglais selon le téléphone.

1. **Accueil** : un anneau montre la part des albums choisis déjà à l'abri sur le PC, avec « 142 nouveaux · 1,2 Go ». Ça se calcule sans réseau, d'après les sauvegardes passées. En dessous : le PC (en ligne ou non) et les albums, puis le bouton « Sauvegarder 142 fichiers ». Pendant l'envoi : l'anneau suit la progression, avec la vitesse sur les 5 dernières secondes et sa courbe, le temps restant, la vignette de chaque photo en cours, et un bouton Arrêter.
2. **Ton PC** : la ligne à coller sur le PC, puis trois étapes. On choisit le PC parmi ceux trouvés sur le Wi-Fi (ou on tape son adresse), on se connecte, et on choisit le dossier partagé dans la liste. Un test écrit puis efface un fichier. Ensuite il y a un test de vitesse (128 Mo envoyés puis effacés). Le mot de passe est rangé chiffré (expo-secure-store).
3. **Albums** : une grille avec la couverture de chaque album, son nombre de fichiers et sa taille. On coche ce qu'on veut, Camera est coché au départ.
4. **Libérer de la place** : choix de l'ancienneté (tout, 1 mois, 3 mois, 1 an) et place récupérable. L'appli relit chaque copie sur le PC et la compare octet par octet (MD5) à l'original. Seuls les fichiers identiques partent : Android demande lui-même la confirmation, puis les met à la corbeille.

## Règles reprises de PixelGuard

- Dossier du mois : `2026 Novembre` en français, `2026 November` en anglais, exactement comme PixelGuard. Les copies par USB et par Wi-Fi tombent donc dans les mêmes dossiers.
- Le mois vient du nom du fichier (`20261125_...`, `IMG_2026...`, `PXL_...`, `IMG-...-WA...`), sinon de la date de prise de vue.
- Même nom et même taille dans le dossier du mois : déjà copié, on saute.
- Même nom mais taille différente : autre fichier, on l'enregistre en `nom (1).jpg`.
- Copie sous `nom.part`, renommée seulement quand elle est complète et à la bonne taille. Un transfert coupé ne laisse jamais un faux fichier fini.

## Sécurité et réseau

- Réseau local seulement : la sauvegarde ne part que sur un Wi-Fi.
- SMB 2 ou 3 avec signature, comme l'exige Windows 11. Pas de SMB 1.
- L'appli demande l'accès à la position des médias, sinon Android retire le GPS des photos qu'elle lit.

## Technique

- Module natif local `modules/pgnative` :
  - `SmbCore.java` : le cœur SMB en Java pur, testé sur un ordinateur contre un serveur SMB de test. Il gère l'envoi en flux continu (4 écritures en vol), la relecture MD5, la liste des partages (SRVSVC) et le nom NetBIOS.
  - `HybridSecurityProvider.java` : la crypto du système d'abord, BouncyCastle en secours.
  - `PgNativeModule.kt` : la galerie (MediaStore), la découverte des PC du Wi-Fi, le verrou Wi-Fi basse latence et la corbeille Android.
- smbj 0.15 (Apache-2.0) pour SMB 2/3.
- Écrans avec Expo Router (`src/app`), anneau et courbe en SVG, vignettes avec expo-image, police Inter.
- Le détail des choix de vitesse est dans [AUDIT.md](AUDIT.md).
- La logique pure (mois, noms, doublons) est en TypeScript sans dépendance, testée avec `node --test`.
- Build APK en local (prebuild + gradlew), seulement sur demande.

## iPhone

Même appli, même JS. Seul le module natif change : `modules/pgnative/ios`, en Swift et en C, avec la même API (`PgApi`).

- **Installation** : pas d'App Store. Build sur le Mac (Xcode), `.ipa` installée avec SideStore et un Apple ID gratuit, renouvelée toute seule tous les 7 jours. Les commandes sont dans le README.
- **Galerie** : PhotoKit. Albums : la Pellicule (cochée au départ), les albums intelligents utiles (Captures d'écran, Selfies, Vidéos, Live Photos, Favoris...) et les albums créés. Une photo dans plusieurs albums ne part qu'une fois, avec l'album le plus précis.
- **Fichiers envoyés** : l'original tel quel, octet pour octet (pas de conversion, la vérification MD5 reste possible). HEIC reste HEIC : Windows a besoin de l'extension HEIF (gratuite) pour l'afficher. Une Live Photo donne deux fichiers de même nom (`IMG_1234.HEIC` et `IMG_1234.MOV`), une photo retouchée donne l'original et `IMG_E1234.HEIC`, comme une copie par câble vers Windows. La vidéo d'une Live Photo suit la photo (filtre « Photos », dossier Photos).
- **iCloud** : si « Optimiser le stockage » est actif, iOS télécharge l'original depuis iCloud avant l'envoi.
- **SMB** : libsmb2 (LGPL-2.1+, compatible GPL-3.0), embarqué dans le module. `PgSmb.c` reprend `SmbCore.java` : 4 écritures en vol, `.part` puis renommage sans écraser, reprise d'un `.part` seulement s'il vient du même original, MD5 relu, liste des partages, nom NetBIOS. Signature exigée, chiffrement SMB 3 (AES-CCM, AES matériel ARMv8) si le PC le permet, sinon signé et l'appli le dit. Jusqu'à 4 connexions, une par envoi en parallèle.
- **Découverte** : port 445 sur le /24 du Wi-Fi, nom NetBIOS ou DNS, adresses locales seulement. iOS demande l'accès au réseau local la première fois. Dans le simulateur, la recherche se limite au serveur de test local (`127.0.0.1:4445`) pour ne pas balayer le réseau du Mac.
- **Libérer de la place** : `PHAssetChangeRequest.deleteAssets`, iOS demande confirmation et garde 30 jours dans « Supprimés récemment ». Une photo n'est supprimée que si tous ses fichiers sont vérifiés.
- **Limites** : pas de sauvegarde longue en arrière-plan. L'écran reste allumé pendant l'envoi et l'appli le dit. Si on change d'appli, iOS laisse une trentaine de secondes : l'envoi s'arrête proprement et une vidéo coupée reprendra.
- **Banc d'essai** : `modules/pgnative/ios-test/run.sh` teste `PgSmb.c` sur le Mac contre impacket (mêmes cas que `jvm-test`). `run.sh --serve` lance le serveur pour essayer l'appli dans le simulateur.

## Sous-dossiers des mois

Un fichier rangé à la main dans un sous-dossier du mois (« 2026 Novembre/La Réunion », trois niveaux au plus, sans `_Doublons` ni dossier caché) compte comme déjà sur le PC : la comparaison lit ces sous-dossiers et l'index retient le chemin réel. Les nouveaux envois vont toujours à la racine du mois, et un nom pris seulement dans un sous-dossier ne force pas de « nom (1) ». La carte des mois compte aussi ces sous-dossiers.

## Outils du PC (0.5.0)

Un écran « Sur le PC » regroupe ce qui regarde les copies déjà faites.

- **Disque dur externe.** Le fichier de préparation du PC installe (avec accord) une tâche du système « PixelGuard disque dur » (`%ProgramData%\PixelGuard\disque.ps1`) qui passe chaque minute. Elle note les disques externes branchés (USB, carte SD, jamais le disque du système ni celui des photos) et applique la demande que le téléphone dépose à la racine du partage (`.pixelguard-disque-demande.json` : tel disque, tel dossier, ou arrêter). Le dossier choisi est marqué (fichier caché `.pixelguard-disque`), le disque est retrouvé quelle que soit sa lettre. Si le disque est branché et que des dossiers du PC ont bougé, robocopy copie les fichiers absents (`/XC /XN /XO` : jamais de remplacement, jamais d'effacement), puis chaque copie est relue des deux côtés (MD5). Le bilan (`.pixelguard-disque.json`) est réécrit à chaque passage : surveillance active, disques branchés, copie en cours (fichiers vérifiés sur le total), erreurs, résultat de la dernière demande. L'option [S] du fichier permet encore de choisir le dossier depuis le PC. Relancer le fichier sur un PC déjà préparé le met à jour par défaut (Entrée) sans changer le mot de passe : le téléphone garde son code. Pendant la copie, le bilan donne le nombre de fichiers copiés (toutes les 15 s), puis vérifiés. Tant que la surveillance n'est pas installée, l'écran du disque donne l'adresse où le PC télécharge le fichier depuis le téléphone.
- **Deux copies avant de libérer.** Après chaque copie sur le disque, la tâche écrit `.pixelguard-disque-liste.txt` : les fichiers du PC présents sur le disque (même chemin, même taille, pas signalés différents). Quand un disque est choisi, « Libérer de la place » ne propose par défaut que ce qui est dans cette liste (case à décocher), puis vérifie la copie du PC (MD5) comme avant.
- **Place libre.** Le téléphone demande au PC la place libre du disque qui porte le partage (SMB, FileFsFullSizeInformation ; un PC qui ne répond pas donne « inconnu »). L'accueil prévient quand l'envoi ne tient pas (avec 1 Go de marge) ou qu'il reste moins de 5 % du disque, et demande confirmation avant une sauvegarde qui ne tiendra pas. La tâche note aussi la place du PC et du disque dur, et ce qu'il reste à y copier : l'écran du disque prévient de la même façon.
- **Vérification mensuelle du disque.** Une fois par mois, la tâche relit tout le disque et le compare aux fichiers du PC (MD5), par morceaux de 5 Go au plus par passage, en reprenant où elle s'était arrêtée. Un fichier différent est signalé (et sort de la liste « aussi sur le disque »), jamais remplacé.
- **Doublons.** Photos et vidéos. L'appli liste tout le dossier du téléphone sur le PC, relit (MD5) seulement les fichiers de même taille, et propose de garder la copie rangée dans le mois de sa date de prise de vue (EXIF lu sur les 128 premiers Ko), puis le nom d'origine. Les autres vont dans `_Doublons`, au même chemin relatif ; l'index suit la copie gardée. Rien n'est effacé. Chaque fichier se voit en grand (copié dans le cache ; une vidéo donne une image tirée vers 1 s, 300 Mo au plus).
- **Vérifier les copies.** Chaque copie qui a une empreinte (envoyée depuis la 0.4.0) est relue et comparée.
- **Carte des mois.** Par mois : téléphone (et déjà sur le PC), dossier du mois sur le PC, disque dur (d'après le bilan).
- **Ramener des photos.** On parcourt les dossiers du PC (vignettes EXIF des JPEG, 64 Ko lus), on choisit, et les fichiers reviennent dans la galerie (Android : `Pictures/PixelGuard` et `Movies/PixelGuard` ; iPhone : Photos).

## Plus tard, pas dans le prototype

- sauvegarde en arrière-plan avec notification (service de premier plan)
- choix entre corbeille et suppression définitive
- traductions au-delà du français et de l'anglais
