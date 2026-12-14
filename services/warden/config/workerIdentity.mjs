/** @file Shared identity checks for optional, independently managed conversion workers. */

/** @param {string} name Managed service identity. @returns {boolean} Whether this is a bounded worker name. */
export const isRavenWorkerService = name => /^scriptarr-raven-worker(?:-[a-z][a-z0-9-]{0,31})?$/.test(String(name));

/** @param {object} topology Validated placement. @returns {string[]} Assigned conversion worker services. */
export const ravenWorkerServices = topology => Object.keys(topology.owners || {}).filter(isRavenWorkerService);
