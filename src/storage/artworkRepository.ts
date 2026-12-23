import type { ArtworkRepository } from '../application/artwork/artworkRepository.ts'
export type { ArtworkRepository, TrashEntry } from '../application/artwork/artworkRepository.ts'

let webRepositoryPromise: Promise<ArtworkRepository> | undefined
function loadWebArtworkRepository(): Promise<ArtworkRepository> {
  return (webRepositoryPromise ??= import('../platform/web/artworkRepository.ts')
    .then(({ createWebArtworkRepository }) => createWebArtworkRepository())
    .catch(error => { webRepositoryPromise = undefined; throw error }))
}

function createLazyWebArtworkRepository(): ArtworkRepository {
  return {
    readHistory: signal => loadWebArtworkRepository().then(repo => repo.readHistory(signal)),
    readArtwork: (id, signal) => loadWebArtworkRepository().then(repo => repo.readArtwork(id, signal)),
    searchArtworks: (query, signal) => loadWebArtworkRepository().then(repo => repo.searchArtworks(query, signal)),
    readProjects: () => loadWebArtworkRepository().then(repo => repo.readProjects()),
    createProject: input => loadWebArtworkRepository().then(repo => repo.createProject(input)),
    saveSmartAlbum: input => loadWebArtworkRepository().then(repo => repo.saveSmartAlbum(input)),
    deleteSmartAlbum: input => loadWebArtworkRepository().then(repo => repo.deleteSmartAlbum(input)),
    readLibrarySnapshot: () => loadWebArtworkRepository().then(repo => repo.readLibrarySnapshot()),
    readRecentHistory: (signal, limit) => loadWebArtworkRepository().then(repo => repo.readRecentHistory(signal, limit)),
    readPreferenceHistory: () => loadWebArtworkRepository().then(repo => repo.readPreferenceHistory()),
    getImage: (id, signal) => loadWebArtworkRepository().then(repo => repo.getImage(id, signal)),
    putImage: blob => loadWebArtworkRepository().then(repo => repo.putImage(blob)),
    deleteImage: id => loadWebArtworkRepository().then(repo => repo.deleteImage(id)),
    countImages: () => loadWebArtworkRepository().then(repo => repo.countImages()),
    getThumbnail: id => loadWebArtworkRepository().then(repo => repo.getThumbnail(id)),
    setThumbnail: (id, dataUrl) => loadWebArtworkRepository().then(repo => repo.setThumbnail(id, dataUrl)),
    cacheThumbnail: (id, blob) => loadWebArtworkRepository().then(repo => repo.cacheThumbnail(id, blob)),
    withStaging: work => loadWebArtworkRepository().then(repo => repo.withStaging(work)),
    appendArtwork: entry => loadWebArtworkRepository().then(repo => repo.appendArtwork(entry)),
    resolveArtworkImport: (input, command, access) => loadWebArtworkRepository().then(repo => repo.resolveArtworkImport(input, command, access)),
    organizeArtworks: input => loadWebArtworkRepository().then(repo => repo.organizeArtworks(input)),
    undoArtworkOrganization: receipt => loadWebArtworkRepository().then(repo => repo.undoArtworkOrganization(receipt)),
    patchArtwork: (id, patch) => loadWebArtworkRepository().then(repo => repo.patchArtwork(id, patch)),
    patchArtworks: patches => loadWebArtworkRepository().then(repo => repo.patchArtworks(patches)),
    softDeleteArtwork: id => loadWebArtworkRepository().then(repo => repo.softDeleteArtwork(id)),
    softDeleteArtworks: ids => loadWebArtworkRepository().then(repo => repo.softDeleteArtworks(ids)),
    restoreArtwork: id => loadWebArtworkRepository().then(repo => repo.restoreArtwork(id)),
    restoreArtworks: ids => loadWebArtworkRepository().then(repo => repo.restoreArtworks(ids)),
    purgeExpiredTrash: () => loadWebArtworkRepository().then(repo => repo.purgeExpiredTrash()),
    purgeTrash: entries => loadWebArtworkRepository().then(repo => repo.purgeTrash(entries)),
    listTrash: () => loadWebArtworkRepository().then(repo => repo.listTrash()),
  }
}

/** Default Web authority (loaded lazily so desktop boots never download IDB storage).
 * Desktop activation replaces this once its migration is verified. */
export let artworkRepository: ArtworkRepository = createLazyWebArtworkRepository()

export function configureArtworkRepository(repository: ArtworkRepository): void {
  artworkRepository = repository
}
