// Le cœur SMB de PixelGuard sur iPhone, en C au-dessus de libsmb2 : le même travail que
// SmbCore.java côté Android (envoi en flux continu, reprise d'un « .part », renommage sans
// écraser, MD5 relu, liste des partages, nom NetBIOS, lecture partielle, déplacement et retour
// d'un fichier vers le téléphone, petit fichier déposé pour le PC, place sur le disque du PC).
// Testable sur le Mac sans iPhone.
#ifndef PG_SMB_H
#define PG_SMB_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct pgs_conn pgs_conn;

/** Codes renvoyés, traduits en messages et en codes JS par le module Swift. */
enum {
  PGS_OK = 0,
  PGS_UNREACHABLE = 1,
  PGS_AUTH = 2,
  PGS_SHARE = 3,
  PGS_SMB = 4,        // refus du PC, le statut NT est dans le message
  PGS_CONNECTION = 5, // connexion perdue
  PGS_TRANSFER = 6,   // lecture locale ratée, copie incomplète
  PGS_EXISTS = 7,     // nom déjà pris au renommage
  PGS_CANCELLED = 8,
  PGS_NOT_FOUND = 9,
  PGS_NOT_ENCRYPTED = 10, // chiffrement exigé, mais le PC ne sait pas (SMB 2) ou refuse
  PGS_PC_CHANGED = 11,    // le PC annonce un autre nom que celui appairé : rien n'a été envoyé
  PGS_BUSY = 12,          // le PC garde le « .part » ouvert (autre appareil, ou envoi coupé à l'instant)
  PGS_TOO_BIG = 13,       // plus que ce qu'accepte pgs_write_small
  PGS_SOURCE = 14,        // lecture de l'original coupée (iCloud) : le « .part » est gardé pour reprendre
  PGS_CHANGED = 15,       // l'original fait plus que la taille annoncée : rien n'est renommé
};

/** Chiffrement demandé à pgs_connect2. */
enum { PGS_SEAL_NO = 0, PGS_SEAL_MUST = 1, PGS_SEAL_IF_POSSIBLE = 2 };

/** 1 Mo par écriture SMB (moins si le PC l'impose), 4 écritures en vol par fichier. */
#define PGS_CHUNK (1 << 20)
#define PGS_DEPTH 4
/** En dessous de 8 Mo, recommencer coûte moins que vérifier la reprise. */
#define PGS_RESUME_MIN (8LL << 20)

typedef struct {
  uint16_t dialect; // 0x0202, 0x0210, 0x0300, 0x0302, 0x0311
  int sign;         // messages signés (ou chiffrés, ce qui vaut mieux)
  int seal;         // contenu chiffré en SMB 3
  uint32_t max_write;
  uint32_t max_read;
} pgs_info;

/**
 * Connexion à `share` (« IPC$ » pour lister les partages). `server` est déjà une adresse IP,
 * avec son port : « 192.168.1.20:445 » ou « [fe80::1]:445 ». `encrypt` : chiffrement SMB 3 si
 * le PC le permet, sinon on continue signé et `seal` vaut 0.
 */
int pgs_connect(const char *server, const char *share, const char *domain, const char *user,
                const char *password, int encrypt, pgs_conn **out, char *err, size_t errlen);
/**
 * Comme pgs_connect, avec :
 * - `seal` : PGS_SEAL_MUST refuse une connexion non chiffrée (PGS_NOT_ENCRYPTED) au lieu de
 *   continuer seulement signé ; PGS_SEAL_IF_POSSIBLE (appairage) continue signé ;
 * - `expected_name` : nom NetBIOS que le PC doit annoncer dans le défi NTLM (NULL ou "" : pas
 *   de contrôle). Un autre nom donne PGS_PC_CHANGED, avant d'envoyer l'utilisateur et la
 *   réponse au mot de passe ;
 * - `seen` : reçoit le nom annoncé par le PC ("" s'il n'en annonce pas).
 */
int pgs_connect2(const char *server, const char *share, const char *domain, const char *user,
                 const char *password, int seal, const char *expected_name, char *seen, size_t seenlen,
                 pgs_conn **out, char *err, size_t errlen);
void pgs_close(pgs_conn *c);
/** La connexion tient encore (pas de coupure vue). */
int pgs_alive(pgs_conn *c);
void pgs_get_info(pgs_conn *c, pgs_info *info);
const char *pgs_dialect_name(uint16_t dialect);

typedef void (*pgs_name_cb)(void *ctx, const char *name);
/** Les dossiers partagés visibles (sans C$, ADMIN$, IPC$...). Connexion à IPC$. */
int pgs_list_shares(pgs_conn *c, pgs_name_cb cb, void *ctx, char *err, size_t errlen);

typedef void (*pgs_entry_cb)(void *ctx, const char *name, uint64_t size, int dir);
/** Contenu d'un dossier (vide s'il n'existe pas encore). */
int pgs_list(pgs_conn *c, const char *dir, pgs_entry_cb cb, void *ctx, char *err, size_t errlen);
/**
 * Taille lue sur le fichier lui-même, pas dans la liste du dossier (Windows peut y montrer une
 * taille pas encore à jour, ou une liste incomplète). `*size` vaut -1 s'il n'existe pas.
 */
int pgs_stat(pgs_conn *c, const char *path, int64_t *size, char *err, size_t errlen);
/** Crée chaque niveau sans demander avant s'il existe. */
int pgs_mkdirs(pgs_conn *c, const char *dir, char *err, size_t errlen);
/** Écrit puis efface « dir/.pixelguard-test ». */
int pgs_test_write(pgs_conn *c, const char *dir, char *err, size_t errlen);

/** La source d'un envoi : il faut pouvoir la rouvrir et la relire depuis le début. */
typedef struct {
  void *ctx;
  int (*open)(void *ctx);                           // 0 si ok
  int (*read)(void *ctx, uint8_t *buf, int max);    // octets lus, 0 à la fin, <0 en cas d'erreur
  void (*close)(void *ctx);
  void (*progress)(void *ctx, int64_t done);        // octets confirmés par le PC
  int (*cancelled)(void *ctx);
} pgs_source;

/**
 * Écrit la source sous « target.part » avec PGS_DEPTH écritures en vol, puis renomme en
 * « target » sans écraser (PGS_EXISTS si le nom est pris). Si `may_resume` (le téléphone sait
 * que ce « .part » vient de ce même original), un envoi coupé reprend là où il s'était arrêté,
 * après contrôle de ses 64 derniers Ko. Si `keep` vaut 0, le fichier est effacé à la fin (test
 * de vitesse). `sent` reçoit la taille écrite.
 * `md5` (NULL : pas calculé) reçoit, si tout va bien, le MD5 en hexadécimal minuscule de tout
 * l'original tel que lu et envoyé. En reprise, le début déjà sur le PC est relu et compté aussi.
 * PGS_BUSY : le « .part » est ouvert ailleurs, il est laissé tel quel. Un PC qui ne répond plus
 * (120 s) compte comme une coupure (PGS_CONNECTION). Arrêter est pris en compte même pendant
 * qu'on attend le PC ou qu'on relit le début d'une reprise.
 */
int pgs_upload(pgs_conn *c, pgs_source *src, const char *target, int64_t expected, int keep,
               int may_resume, int64_t *sent, char md5[33], char *err, size_t errlen);

/**
 * MD5 de la copie du PC (32 caractères hexadécimaux dans `out`). Si la copie n'a pas `size`
 * octets, `out` vaut « taille:N » ou « court:N ». PGS_NOT_FOUND si elle n'existe pas.
 */
int pgs_md5_remote(pgs_conn *c, const char *path, int64_t size, int (*cancelled)(void *),
                   void *ctx, char out[64], char *err, size_t errlen);

/** Au plus 1 Mo par lecture de pgs_read_remote. */
enum { PGS_READ_MAX = 1 << 20 };

/**
 * Lit au plus `length` octets (plafonné à PGS_READ_MAX) à partir de `offset` dans `buf`, qui doit
 * pouvoir les recevoir. `got` reçoit le nombre lu : moins si le fichier est plus court, 0 si
 * `offset` est au-delà de la fin. Sert à lire l'EXIF sans tout ramener. PGS_NOT_FOUND s'il
 * n'existe pas.
 */
int pgs_read_remote(pgs_conn *c, const char *path, int64_t offset, int64_t length, uint8_t *buf, int *got,
                    char *err, size_t errlen);

/**
 * Crée les dossiers parents de `to`, puis renomme `from` en `to` dans le même partage, sans
 * jamais écraser : PGS_EXISTS si `to` existe, PGS_NOT_FOUND si `from` n'existe pas (rien n'est
 * créé dans ce cas).
 */
int pgs_move(pgs_conn *c, const char *from, const char *to, char *err, size_t errlen);

/**
 * Ramène le fichier `path` du PC dans le fichier local `local` (créé ou vidé). La copie du PC
 * doit faire `expected` octets, et tout autant doit être lu : sinon PGS_TRANSFER (« Copie
 * incomplète »). `progress` reçoit les octets reçus après chaque bloc, Arrêter est regardé entre
 * les blocs (PGS_CANCELLED). En cas d'échec, le fichier local est effacé. PGS_NOT_FOUND si la
 * copie n'existe pas.
 */
int pgs_download(pgs_conn *c, const char *path, const char *local, int64_t expected,
                 void (*progress)(void *, int64_t), int (*cancelled)(void *), void *ctx, int64_t *got,
                 char *err, size_t errlen);

/** Au plus 1 Mo par pgs_write_small. */
enum { PGS_WRITE_MAX = 1 << 20 };

/**
 * Crée ou remplace `path` avec les `len` octets de `data` (une demande lue par une tâche du PC),
 * dossiers parents créés au besoin. Pas de « .part » : c'est petit. Au-delà de PGS_WRITE_MAX,
 * PGS_TOO_BIG et rien n'est touché sur le PC. Un fichier à moitié écrit est effacé, pour que le
 * PC ne lise jamais une demande tronquée.
 */
int pgs_write_small(pgs_conn *c, const char *path, const uint8_t *data, size_t len, char *err, size_t errlen);

/**
 * Place sur le disque qui porte le partage, en octets, lue à sa racine : `avail` reçoit l'espace
 * libre utilisable par ce compte (quotas compris), `total` la taille du disque.
 */
int pgs_share_space(pgs_conn *c, int64_t *avail, int64_t *total, char *err, size_t errlen);

/** Requête NetBIOS « node status » (50 octets) : le PC répond avec son nom. */
size_t pgs_nbstat_query(uint8_t buf[50], uint16_t txid);
/** Le nom de machine dans la réponse (0 si trouvé). */
int pgs_nbstat_name(const uint8_t *buf, int len, char *out, size_t outlen);

#ifdef __cplusplus
}
#endif

#endif
