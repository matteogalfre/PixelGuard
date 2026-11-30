"""Serveur SMB de test (impacket) pour le banc d'essai iPhone.

impacket répond à certaines erreurs (mot de passe refusé, partage absent, dossier qui existe
déjà) avec la réponse normale de la commande au lieu d'une réponse d'erreur SMB2. Windows et
Samba envoient une vraie réponse d'erreur, que libsmb2 attend : on corrige ça ici, au vol.

impacket ne sait pas non plus dire la place sur le disque en SMB2 : il confond la classe 7 des
volumes (FileFsFullSizeInformation) avec celle des fichiers (FileEaInformation) et renvoie 4
octets nuls. On répond avec le vrai disque du dossier partagé, comme le ferait Windows.

Usage : smbserver.py PARTAGE DOSSIER [port] [lecture-seule]
"""
import os
import sys

from impacket import smb, smbserver
from impacket import smb3structs as smb2
from impacket.nt_errors import STATUS_BUFFER_OVERFLOW, STATUS_MORE_PROCESSING_REQUIRED, STATUS_SUCCESS
from impacket.ntlm import compute_lmhash, compute_nthash

FINE = {STATUS_SUCCESS, STATUS_MORE_PROCESSING_REQUIRED, STATUS_BUFFER_OVERFLOW}


def proper_errors(handler):
    def wrapped(conn_id, server, packet):
        commands, packets, code = handler(conn_id, server, packet)
        if code not in FINE:
            if commands:
                commands = [smb2.SMB2Error() for _ in commands]
            for p in packets or []:
                p['Data'] = smb2.SMB2Error()  # signé à nouveau juste avant l'envoi
        return commands, packets, code

    return wrapped


def disk_space(handler):
    def wrapped(conn_id, server, packet):
        commands, packets, code = handler(conn_id, server, packet)
        query = smb2.SMB2QueryInfo(packet['Data'])
        if (code == STATUS_SUCCESS and commands and query['InfoType'] == smb2.SMB2_0_INFO_FILESYSTEM
                and query['FileInfoClass'] == smb2.SMB2_FILESYSTEM_FULL_SIZE_INFO):
            # Tout le partage est sur le même disque : sa racine suffit.
            shares = server.getConnectionData(conn_id)['ConnectedShares']
            st = os.statvfs(shares[packet['TreeID']]['path'])
            data = smb.SMBFileFsFullSizeInformation()
            data['TotalAllocationUnits'] = st.f_blocks
            data['CallerAvailableAllocationUnits'] = st.f_bavail
            data['ActualAvailableAllocationUnits'] = st.f_bfree
            data['SectorsPerAllocationUnit'] = 1
            data['BytesPerSector'] = st.f_frsize
            commands[0]['OutputBufferLength'] = len(data)
            commands[0]['Buffer'] = data.getData()
        return commands, packets, code

    return wrapped


def main():
    share, path = sys.argv[1], sys.argv[2]
    port = int(sys.argv[3]) if len(sys.argv) > 3 else 4445
    read_only = len(sys.argv) > 4 and sys.argv[4] == 'ro'
    server = smbserver.SimpleSMBServer(listenAddress='127.0.0.1', listenPort=port)
    server.addShare(share.upper(), path, '', readOnly='yes' if read_only else 'no')
    server.setSMB2Support(True)
    server.addCredential('test', 0, compute_lmhash('test'), compute_nthash('test'))
    inner = server._SimpleSMBServer__server
    table = inner._SMBSERVER__smb2Commands
    table[smb2.SMB2_QUERY_INFO] = disk_space(table[smb2.SMB2_QUERY_INFO])
    for command in list(table):
        table[command] = proper_errors(table[command])
    server.start()


if __name__ == '__main__':
    main()
