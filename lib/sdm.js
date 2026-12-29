const cds = require("@sap/cds/lib");
const NodeCache = require("node-cache");
const cache = new NodeCache();
const {
  getRepositoryInfo,
  getFolderIdByPath,
  getFolderIdByIDAsPath,
  createFolder,
  createAttachment,
  editLink,
  deleteAttachmentsOfFolder,
  deleteFolderWithAttachments,
  getAttachment,
  readAttachment,
  updateAttachment,
} = require("./handler/index");
const {
  isRepositoryVersioned,
  getConfigurations,
  isRestrictedCharactersInName,
  getStatusCondition,
  getPropertyTitles,
  getSecondaryPropertiesWithInvalidDefinition,
  getSecondaryTypeProperties,
  getUpdatedSecondaryProperties,
  getSdmInstanceName,
  getSdmClientId,
  transformSDMServiceBindingToJWTBearerCredentialsDestination,
  transformSDMServiceBindingToClientCredentialsDestination,
  isClientCredentialForced
} = require("./util/index");
const {
  getDraftAttachments,
  getDraftAttachmentsForUpID,
  getFileNameForAttachmentID,
  getPropertiesForID,
  getURLsToDeleteFromAttachments,
  getURLsToDeleteFromDraftAttachments,
  getURLToDeleteFromDraftAttachments,
  getURLFromAttachments,
  getMetadataForOpenAttachment,
  getDraftAttachmentsMetadataForLinkCreation,
  getFolderIdForEntity,
  updateAttachmentInDraft,
  updateLinkInDraft,
  setRepositoryId,
  getDraftAdministrativeData_DraftUUIDForUpId,
  getAttachmentById,
  editLinkInDraft,
  getDraftOwnerForParent,
} = require("../lib/persistence");
const {
  duplicateDraftFileErr,
  renameFileErr,
  virusFileErr,
  duplicateFileErr,
  versionedRepositoryErr,
  otherFileErr,
  userDoesNotHaveRequiredScope,
  userNotAuthorisedError,
  renameOtherFilesErr,
  nameConstrainErr,
  linkNameConstraintMessage,
  sdmRolesErrorMessage,
  unsupportedProperties,
  noSDMRolesErrorMessage,
  unsupportedPropertiesErrorMessage,
  badRequestErrorMessage,
  emptyFileNameErr,
  userNotAuthorisedErrorLink,
  userNotAuthorisedErrorEditLink,
  attachmentIDRegex,
  editLinkNotFoundErr,
  userNotAuthorisedOpenLink,
  userNotAuthorisedReadError,
  attachmentNotFound,
  errorMessage,
  mimeTypeInvalidError,
  largFileVirusScanErr
} = require("./util/messageConsts");
const { getDestinationFromServiceBinding,retrieveJwt} = require('@sap-cloud-sdk/connectivity');
const { executeHttpRequest } = require('@sap-cloud-sdk/http-client');
const LOG = cds.log('sdm', cds.env);

// Resolve the base class across @cap-js/attachments layouts: 3.8 ships it at
// "srv/basic", 3.12+ ships it at "srv/attachments/basic". Try both so the
// plugin works regardless of which version actually got installed.
function resolveAttachmentsBasic() {
  try {
    return require("@cap-js/attachments/srv/attachments/basic");
  } catch {
    return require("@cap-js/attachments/srv/basic");
  }
}

const FILE_SIZE_THRESHOLD = 400 * 1024 * 1024; // 400 MB — files above this use the chunked upload path

module.exports = class SDMAttachmentsService extends resolveAttachmentsBasic() {
  async init() {
    this.creds = this.options.credentials;
    this.originalUrlMap = new Map();
    LOG.info('[INFO] [SDMAttachmentsService] init - service initialized');
    return super.init();
  }
async getTechnicalDestination(){
let subdomain = cds.context?.user?.authInfo?.token?.payload?.ext_attr?.zdn;
 const technicalUserDestn = await getDestinationFromServiceBinding({
      destinationName: getSdmInstanceName(),
      useCache: true,
      serviceBindingTransformFn: (serviceBinding, options) => transformSDMServiceBindingToClientCredentialsDestination(serviceBinding, options,subdomain)
    });
    return technicalUserDestn;
}
  async getDestination(req, attachmentsEntity) {
    // Cache destinations per-composition on the request: a parent with two
    // attachment compositions (one annotated, one not) needs both flavors,
    // and the non-rename callsites still hit '_default' for back-compat.
    const cacheKey = attachmentsEntity?.name || '_default';
    if (req._sdmDestinations?.[cacheKey]) {
      LOG.debug(`[DEBUG] [getDestination] Using cached destination for key=${cacheKey}`);
      return req._sdmDestinations[cacheKey];
    }

    const userJwt =  retrieveJwt(req);
    let destination;
    const _forced = isClientCredentialForced(req, attachmentsEntity);
    const _origin = cds.context?.user?.authInfo?.token?.payload?.origin;
    if (_forced || !_origin) {
      if (!_forced && !_origin) {
        LOG.warn('[WARN] [getDestination] JWT origin claim absent — falling back to client credentials');
      }
      LOG.debug(`[DEBUG] [getDestination] Using client credentials flow for key=${cacheKey}`);
      let subdomain = cds.context?.user?.authInfo?.token?.payload?.ext_attr?.zdn;
      destination = await getDestinationFromServiceBinding({
        destinationName: getSdmInstanceName(),
        useCache: true,
        serviceBindingTransformFn: (serviceBinding, options) => transformSDMServiceBindingToClientCredentialsDestination(serviceBinding, options, subdomain)});
    } else {
      LOG.debug(`[DEBUG] [getDestination] Using JWT bearer flow for key=${cacheKey}`);
      destination = await getDestinationFromServiceBinding({
        destinationName: getSdmInstanceName(),
        jwt: userJwt,
        useCache: true,
        serviceBindingTransformFn: (serviceBinding, options) => transformSDMServiceBindingToJWTBearerCredentialsDestination(serviceBinding, options, userJwt)});
    }


    // Cache for subsequent calls in the same request
    if (!req._sdmDestinations) req._sdmDestinations = {};
    req._sdmDestinations[cacheKey] = destination;
    return destination;
  }
  getSDMCredentials() {
    return this.creds;
  }

  async checkRepositoryType(req) {
    const { repositoryId } = getConfigurations();
    let subdomain = cds.context?.user?.authInfo?.token?.getPayload()?.ext_attr?.zdn || "default-subdomain";
    let repotype = cache.get(repositoryId+"_"+subdomain);
    let isVersioned;
    let repoInfo;
    LOG.debug(`[DEBUG] [checkRepositoryType] repositoryId=${repositoryId} subdomain=${subdomain} cached=${repotype !== undefined}`);
    if (repotype == undefined) {
      const destination = await this.getTechnicalDestination();
      repoInfo = await getRepositoryInfo(req, this.creds, destination);
      isVersioned = isRepositoryVersioned(repoInfo, repositoryId);
    } else {
      isVersioned = repotype == "versioned";
    }
    if (isVersioned) {
      LOG.warn(`[WARN] [checkRepositoryType] Repository ${repositoryId} is versioned - rejecting operation`);
      req.reject(400, versionedRepositoryErr);
    }
  }

  async get(attachments, keys) {
    const response = await getURLFromAttachments(keys, attachments);

    const Key = response?.url;
    LOG.debug(`[DEBUG] [get] Fetching attachment content objectId=${Key}`);
    // Access current request from cds.context for cloud-sdk authentication
    const req = cds.context?.http?.req;
    if (!req) {
      LOG.error('[ERROR] [get] HTTP request context not available');
      throw new Error('HTTP request context not available');
    }
    const destination = await this.getDestination(req, attachments);
    const content = await readAttachment(Key, destination, this.creds);
     if(content && typeof content === 'object' && content.status && content.status == 200){
      return content.data;
      }
    else{
       if(content == "Forbidden"){
          throw Object.assign(new Error(userNotAuthorisedReadError), { status: 403 });
       }
       else if(content =="Not Found"){
          throw Object.assign(new Error(attachmentNotFound), { status: 404 });
       }
          else
          throw Object.assign(new Error(errorMessage), { status: 500 });
    }
  }


  getAttachmentCompositions(targetEntity) {
    const attachmentCompositions = [];
    const entityDef = cds.model.definitions[targetEntity.name];

    if (!entityDef || !entityDef.elements) {
      return attachmentCompositions;
    }

    for (const [elementName, element] of Object.entries(entityDef.elements)) {
      if (element.type === 'cds.Composition' && element.target) {
        const targetDef = cds.model.definitions[element.target];
        if (targetDef && targetDef.includes && (targetDef.includes.includes('sap.attachments.Attachments') || targetDef.includes.includes('Attachments'))) {
          attachmentCompositions.push(elementName);
        }
      }
    }

    return attachmentCompositions;
  }

  async draftEntityRenameHandler(req) {
    const { repositoryId } = getConfigurations();
    const attachmentCompositions = this.getAttachmentCompositions(req.target);
    LOG.debug(`[DEBUG] [draftEntityRenameHandler] entity=${req.target.name} compositions=${attachmentCompositions.length}`);

    for (const composition of attachmentCompositions) {
      await this.processCompositionRename(req, composition, repositoryId);
    }
  }

  async processCompositionRename(req, compositionName, repositoryId) {
    const attachmentsEntity = cds.model.definitions[req.target.name + "." + compositionName];
    if (!attachmentsEntity) {
      return;
    }

    const attachment_val = await getDraftAttachments(attachmentsEntity, req, repositoryId);

    if (attachment_val.length > 0) {

      await this.isFileNameDuplicateInDrafts(attachment_val, req);

      const propertyTitles = getPropertyTitles(attachmentsEntity, attachment_val[0]);
      const secondaryPropertiesWithInvalidDefinitions =
              getSecondaryPropertiesWithInvalidDefinition(
                attachmentsEntity, attachment_val[0]);

      const secondaryTypeProperties = getSecondaryTypeProperties(attachmentsEntity, attachment_val[0]);

      let attachment_val_rename = [];
      let draft_attachments = [];
      draft_attachments = attachment_val.filter(attachment => attachment.HasActiveEntity === false);
      attachment_val_rename = attachment_val.filter(attachment => attachment.HasActiveEntity === true);

      let allErrors = [];

      // Updating draft attachments
      for (const attachment of draft_attachments) {
        const errorResponse = await this.updateDraftAttachments(req, attachment, attachmentsEntity, secondaryPropertiesWithInvalidDefinitions, secondaryTypeProperties, compositionName);
        allErrors = allErrors.concat(errorResponse);
      }

      // Updating non-draft attachments
      for (const attachment of attachment_val_rename) {
        const errorResponse = await this.updateNonDraftAttachments(req, attachment, attachmentsEntity, secondaryPropertiesWithInvalidDefinitions, secondaryTypeProperties, compositionName);
        allErrors = allErrors.concat(errorResponse);
      }

      this.clearSecondaryPropertiesCache(repositoryId);

      const errorMessage = this.handleWarning(allErrors, propertyTitles);
      if(errorMessage.length != 0){
        req.warn(500, errorMessage);
      }
    }
  }

  async updateDraftAttachments(req, attachment, attachmentsEntity, secondaryPropertiesWithInvalidDefinitions, secondaryTypeProperties, compositionName) {
    LOG.debug(`[DEBUG] [updateDraftAttachments] ID=${attachment.ID} composition=${compositionName}`);
    const attachmentData = await this.getAttachementDataInSDM(this.creds.uri, attachment.url, req, attachmentsEntity);
    const filenameInSDM = attachmentData.filename;

    const context = {
      attachment,
      attachmentsEntity,
      filenameInSDM,
      compositionName,
      secondaryProperties: {
        invalidDefinitions: secondaryPropertiesWithInvalidDefinitions,
        typeProperties: secondaryTypeProperties
      }
    };

    return this._updateAttachments(req, context);
  }

  async updateNonDraftAttachments(req, attachment, attachmentsEntity, secondaryPropertiesWithInvalidDefinitions, secondaryTypeProperties, compositionName) {
    LOG.debug(`[DEBUG] [updateNonDraftAttachments] ID=${attachment.ID} composition=${compositionName}`);
    const fileNameInDB = await getFileNameForAttachmentID(attachmentsEntity, attachment.ID);

    const context = {
      attachment,
      attachmentsEntity,
      filenameInSDM: fileNameInDB,
      compositionName,
      secondaryProperties: {
        invalidDefinitions: secondaryPropertiesWithInvalidDefinitions,
        typeProperties: secondaryTypeProperties
      }
    };

    return this._updateAttachments(req, context);
  }

  async _updateAttachments(req, context) {
    const { attachment, attachmentsEntity, filenameInSDM, compositionName, secondaryProperties } = context;
    const { invalidDefinitions, typeProperties } = secondaryProperties;

    let failedReq = [];
    const propertiesInDB = await getPropertiesForID(attachmentsEntity, attachment.ID, typeProperties);
    const updatedSecondaryProperties = getUpdatedSecondaryProperties(attachment, typeProperties, propertiesInDB);
    const filenameInRequest = attachment.filename;

    const validationError = this.validateFilename(filenameInRequest);
    if (validationError) {
      failedReq.push(validationError);
      this.replacePropertiesInAttachment(req, attachment.ID, filenameInSDM, propertiesInDB, typeProperties, compositionName);
      return failedReq;
    }

    if (filenameInSDM !== filenameInRequest) {
      updatedSecondaryProperties["cmis:name"] = filenameInRequest;
    }

    const noteInDB = await this._getNoteFromDB(attachmentsEntity, attachment.ID);
    const noteInRequest = attachment.note ?? null;
    if (noteInRequest !== noteInDB) {
      updatedSecondaryProperties["cmis:description"] = noteInRequest;
    }

    if (Object.keys(updatedSecondaryProperties).length > 0) {
      const updateResult = await this.performAttachmentUpdate(
        req, attachment, updatedSecondaryProperties, invalidDefinitions, filenameInRequest, attachmentsEntity
      );

      if (updateResult.error) {
        failedReq.push(updateResult.error);
        this.replacePropertiesInAttachment(req, attachment.ID, filenameInSDM, propertiesInDB, typeProperties, compositionName);
      }
    }

    return failedReq;
  }

  validateFilename(filename) {
    if (isRestrictedCharactersInName(filename)) {
      return { typeOfError: 'restricted characters', name: filename };
    }
    if (filename == null || filename.trim().length === 0) {
      return { typeOfError: 'empty name', name: filename };
    }
    return null;
  }

  async performAttachmentUpdate(req, attachment, updatedSecondaryProperties, invalidDefinitions, filenameInRequest, attachmentsEntity) {
    LOG.debug(`[DEBUG] [performAttachmentUpdate] filename=${filenameInRequest} objectId=${attachment.url} properties=${Object.keys(updatedSecondaryProperties).join(',')}`);
    try {
      const destination = await this.getDestination(req, attachmentsEntity);
      const responseCode = await updateAttachment(req, attachment, this.creds, destination, updatedSecondaryProperties, invalidDefinitions);

      switch (responseCode) {
        case 403:
          LOG.warn(`[WARN] [performAttachmentUpdate] No SDM roles for filename=${filenameInRequest}`);
          return { error: { typeOfError: 'no sdm roles', name: filenameInRequest } };
        case 409:
          LOG.warn(`[WARN] [performAttachmentUpdate] Duplicate filename=${filenameInRequest}`);
          return { error: { typeOfError: 'duplicate', name: filenameInRequest } };
        case 404:
          LOG.warn(`[WARN] [performAttachmentUpdate] Not found filename=${filenameInRequest}`);
          return { error: { typeOfError: 'not found', name: filenameInRequest } };
        case 200:
        case 201:
          LOG.info(`[INFO] [performAttachmentUpdate] Success filename=${filenameInRequest}`);
          return { success: true };
        default:
          throw new Error(sdmRolesErrorMessage);
      }
    } catch (e) {
      if (e.message.startsWith(unsupportedProperties)) {
        const unsupportedDetails = e.message.substring(unsupportedProperties.length).trim();
        LOG.warn(`[WARN] [performAttachmentUpdate] Unsupported properties: ${unsupportedDetails}`);
        return { error: { typeOfError: 'unsupported properties', details: unsupportedDetails } };
      }
      LOG.error(`[ERROR] [performAttachmentUpdate] Failed filename=${filenameInRequest} error=${e.message}`);
      return { error: { typeOfError: 'bad request', name: filenameInRequest, message: e.message } };
    }
  }

  replacePropertiesInAttachment(req, id, fileName, propertiesInDB, secondaryTypeProperties, compositionName) {
    
    let attachment;
    
    // First try composition-based update (batch updates via parent entity)
    if (compositionName && req.data[compositionName]) {
      attachment = req.data[compositionName].find(element => element.ID === id);
    } 
    // Fallback to direct PATCH operation on attachment entity (non-draft support)
    else if (req.data.ID === id) {
      attachment = req.data;
    }
    if (!attachment) {
      return;
    }

    if (propertiesInDB) {
      for (const [dbKey, dbValue] of Object.entries(propertiesInDB)) {
        const secondaryKey = [...secondaryTypeProperties.entries()]
          .find(([, value]) => value === dbKey)?.[0];

        if (secondaryKey) {
          attachment[secondaryKey] = dbValue;
        }
      }
    }

    // Replace the file name in the attachment
    attachment.filename = fileName;
  }

  clearSecondaryPropertiesCache(repositoryId) {
    const subdomain = cds.context?.user?.authInfo?.token?.getPayload()?.ext_attr?.zdn || "default-subdomain";
    const cacheKey = `validSecondaryProperties_${repositoryId}_${subdomain}`;

    // Check if the cache exists and remove the key
    if (cache.has(cacheKey)) {
      cache.del(cacheKey); // Emptying cache after attachments are updated in loop
    }
  }

  handleWarning(allErrors, propertyTitles) {
    const restrictedCharacters = allErrors.filter(error =>
      error.typeOfError === 'restricted characters'
    );

    const duplicate = allErrors.filter(error =>
      error.typeOfError === 'duplicate'
    );
    const duplicateNames = duplicate.map(attachment => attachment.name);

    const notFound = allErrors.filter(error =>
      error.typeOfError === 'not found'
    );
    const notFoundNames = notFound.map(attachment => attachment.name);

    const noSDMRoles = allErrors.filter(error =>
      error.typeOfError === 'no sdm roles'
    );
    const noSDMRolesNames = noSDMRoles.map(attachment => attachment.name);

    const unsupportedProperties = allErrors.filter(error =>
      error.typeOfError === 'unsupported properties'
    );
    const unsupportedPropertiesDetails = unsupportedProperties.map(attachment => attachment.details);

    const badRequest = allErrors.filter(error =>
      error.typeOfError === 'bad request'
    );

    const emptyFileNames = allErrors.filter(error =>
      error.typeOfError === 'empty name'
    );

    const otherErrors = allErrors.filter(error =>
      error.typeOfError !== 'duplicate'
      && error.typeOfError !== 'not found'
      && error.typeOfError !== 'restricted characters'
      && error.typeOfError !== 'no sdm roles'
      && error.typeOfError !== 'unsupported properties'
      && error.typeOfError !== 'bad request'
      && error.typeOfError !== 'empty name'
    );
    const otherNames = otherErrors.map(attachment => attachment.name);
    const otherMessages = otherErrors.map(attachment => attachment.typeOfError);


    let errorResponse = "";
    if (restrictedCharacters.length > 0) {
      errorResponse += nameConstrainErr(restrictedCharacters.map(attachment => attachment.name), "Update");
    }
    if (duplicateNames.length > 0) {
      errorResponse += renameFileErr(duplicateNames, getStatusCondition(409));
    }
    if (notFoundNames.length > 0) {
      errorResponse += renameFileErr(notFoundNames, getStatusCondition(404));
    }
    if (noSDMRolesNames.length > 0) {
      errorResponse += noSDMRolesErrorMessage(noSDMRolesNames, "update");
    }
    if (unsupportedPropertiesDetails.length > 0) {
      const invalidPropertyNames = [];
      const uniqueValues = new Set();

      // Extract unique values from filesWithUnsupportedProperties
      unsupportedPropertiesDetails.forEach((str) => {
        const values = str.split(",");
        values.forEach((value) => {
          uniqueValues.add(value.trim());
        });
      });

      // Convert the Set to an array and map property titles
      const propertiesList = Array.from(uniqueValues);
      propertiesList.forEach((file) => {
        invalidPropertyNames.push(propertyTitles[file]);
      });

      // Warn if invalid property names exist
      if (invalidPropertyNames.length > 0) {
        errorResponse += unsupportedPropertiesErrorMessage(invalidPropertyNames);
      }
    }
    if (badRequest.length > 0) {
      errorResponse += badRequestErrorMessage(badRequest);
    }
    if (emptyFileNames.length > 0) {
      errorResponse += emptyFileNameErr;
    }
    if (otherNames.length > 0) {
      errorResponse += renameOtherFilesErr(otherNames, otherMessages);
    }
    return errorResponse;
  }

  async getAttachementDataInSDM(uri, objectId, req, attachmentsEntity) {
    const destination = await this.getDestination(req, attachmentsEntity);
    const response = await getAttachment(uri, destination, objectId);
    const responseData = { filename: response?.data?.succinctProperties["cmis:name"], folderId: response?.data?.succinctProperties["sap:parentIds"][0] };
    return responseData;
  }

  /**
   * Returns a handler to copy updated attachments content from draft to active / SDM
   * This overrides the parent class method to provide SDM-specific behavior
   * @param {import('@sap/cds').Entity} attachments - Attachments entity definition
   * @returns {Function} - The draft save handler function
   */
  draftSaveHandler(attachments) {
    // Call parent's draftSaveHandler to get the base handler
    const parentHandler = super.draftSaveHandler(attachments);
    
    // Return a handler that executes parent logic
    return async (res, req) => {
      // Execute parent's draft save logic
      await parentHandler(res, req);
      // Add any SDM-specific logic here if needed in the future
    }
  }

  /**
   * Handler for PUT operations on draft attachments (file upload)
   * This is separate from draftSaveHandler and handles the actual file upload to SDM
   */
  /**
   * Handles file upload for draft attachments
   * Called on PUT of draft attachment entity (e.g., attachments.drafts)
   * @param {import('@sap/cds').Request} req - The request object
   */
  _rejectIfVirusScanLargeFile(req, contentLengthNum) {
    // Use actual buffer size when available — prevents Content-Length spoofing/omission bypass
    const content = req.data?.content;
    const bufferSize = Buffer.isBuffer(content) ? content.length : -1;
    const effectiveSize = Math.max(contentLengthNum, bufferSize);
    if (effectiveSize <= FILE_SIZE_THRESHOLD) return;
    const isVirusScanEnabled = cds.env?.requires?.["sdm"]?.settings?.isVirusScanEnabled;
    if (isVirusScanEnabled === 'true' || isVirusScanEnabled === true) {
      LOG.warn(`[WARN] [draftAttachmentUploadHandler] Rejecting: file size ${effectiveSize} exceeds 400MB limit for virus scan enabled repository`);
      req.reject(409, largFileVirusScanErr);
    }
  }

  async draftAttachmentUploadHandler(req) {

    if (req?.data?.content) {
      // Read actual file size from HTTP Content-Length header so the chunked
      // upload path can be selected before the stream is consumed.
      const rawContentLength = req.req?.headers?.['content-length'] || req.headers?.['content-length'];
      const contentLengthNum = rawContentLength ? parseInt(rawContentLength, 10) : -1;

      LOG.debug('[DEBUG] [draftAttachmentUploadHandler] Processing draft upload request');
      LOG.info(`[INFO] [draftAttachmentUploadHandler] Upload started - Content-Length: ${contentLengthNum} bytes`);

      // Check virus scan before any SDM call — reject large files early.
      this._rejectIfVirusScanLargeFile(req, contentLengthNum);

      const { repositoryId } = getConfigurations();
      await this.checkRepositoryType(req, contentLengthNum);
      const draftAttachments = req.target;

      // Verify the current user owns the parent draft (BOLA protection)
      const up_ = draftAttachments?.keys?.up_?.keys?.[0]?.$generatedFieldName;
      const parentUpId = up_ ? req.data[up_] : null;
      if (parentUpId) {
        const uploadOwner = await getDraftOwnerForParent(draftAttachments, parentUpId);
        if (uploadOwner !== null && uploadOwner !== req.user.id) {
          LOG.warn(`[WARN] [draftAttachmentUploadHandler] User ${req.user.id} attempted upload in draft owned by ${uploadOwner}`);
          req.reject(403, userNotAuthorisedError);
          return;
        }
      }

      const attachment_val = await getDraftAttachmentsForUpID(draftAttachments, req, repositoryId);

      if (attachment_val.length > 0) {
        const attachmentID = req.req.url.match(attachmentIDRegex)[1];
        const attachmentToUpload = attachment_val.find(attachment => attachment.ID === attachmentID);
        const filename = attachmentToUpload ? attachmentToUpload.filename : null;
        if (filename) {
          const nameConstraint = isRestrictedCharactersInName(filename);
          if (nameConstraint) {
            req.reject(409, nameConstrainErr([filename], "Upload"));
          }
        }
        await this.isFileNameDuplicateInDrafts(attachment_val, req);
        let attachment_val_create = [];
        if (req.data.content) {
          attachment_val_create = attachment_val.filter(attachment => attachment.HasActiveEntity === false && attachment.ID === attachmentID);
        }
        if (attachment_val_create.length > 0) {
          attachment_val_create[0].content = req.data.content;
          attachment_val_create[0].contentLength = contentLengthNum;
          await this._preDeleteConflictingDeferredAttachment(req, draftAttachments, attachment_val, filename);
          await this.create(attachment_val_create, draftAttachments, req);
          LOG.info(`[INFO] [draftAttachmentUploadHandler] Upload finished`);
        }
      }
      req.data.content = null;
    }
  }

  async create(attachment_val_create, attachments, req){
    let parentId = await this.getParentId(attachments, req, undefined);
    LOG.debug(`[DEBUG] [create] Resolved parent folder ID ${parentId}`);
    await this.onCreate(
      attachment_val_create,
      this.creds,
      req,
      parentId
    );
  }

  /**
   * Returns true when the entity owning `attachments` has more than one
   * Composition of Attachments defined in the CDS model.
   * @private
   */
  isMultiCompositionEntity(attachments) {
    // Entity name pattern: "Srv.ParentEntity.compositionName"
    const parts = attachments.name.replace(/\.drafts$/, '').split('.');
    if (parts.length < 2) return false;
    const parentEntityName = parts.slice(0, -1).join('.');
    const parentEntity = cds.model.definitions[parentEntityName];
    if (!parentEntity) return false;
    return this.getAttachmentCompositions(parentEntity).length > 1;
  }

  /**
   * Derives the composition name from the attachment entity name.
   * e.g. "ProcessorService.Incidents.references" → "references"
   * @private
   */
  getCompositionName(attachments) {
    return attachments.name.replace(/\.drafts$/, '').split('.').pop();
  }

  /**
   * For multi-composition entities, creates/finds a folder named {entityId}_{compositionName}
   * directly under /root/. This ensures each composition section has its own isolated folder.
   * @private
   */
  async getOrCreateCompositionFolder(attachments, req, upId, compositionName) {
    const { repositoryId } = getConfigurations();
    const up_ = attachments.keys.up_.keys[0].$generatedFieldName;
    const entityId = req.data[up_] || upId;
    const composedFolderName = `${entityId}_${compositionName}`;

    const folderIds = await getFolderIdForEntity(attachments, req, repositoryId, upId);
    for (const folder of folderIds) {
      if (folder.folderId !== null) {
        return folder.folderId;
      }
    }

    // Try to find the folder in SDM by path /root/{entityId}_{compositionName}
    const destination = await this.getDestination(req);
    const getFolderByPathURL =
      this.creds.uri +
      "browser/" +
      repositoryId +
      "/root/" +
      composedFolderName +
      "?cmisselector=object";
    try {
      const response = await executeHttpRequest(
        destination, { method: 'GET', url: getFolderByPathURL }
      );
      return response.data.properties["cmis:objectId"].value;
    } catch {
      // Folder doesn't exist yet — create it below
    }

    const originalUpValue = req.data[up_];
    req.data[up_] = composedFolderName;
    const response = await createFolder(
      req,
      this.creds,
      attachments,
      composedFolderName,
      destination
    );
    // Restore original value
    req.data[up_] = originalUpValue;

    if (response.status == 201) {
      return response.data.succinctProperties["cmis:objectId"];
    }
    if (response.status == 403 && response.response?.data == userDoesNotHaveRequiredScope) {
      LOG.error('[ERROR] [getOrCreateCompositionFolder] User not authorized to create composition folder');
      req.reject(403, userNotAuthorisedError);
    }
    // If folder creation failed (e.g., 409 conflict), try to fetch it again
    try {
      const retryResponse = await executeHttpRequest(
        destination, { method: 'GET', url: getFolderByPathURL }
      );
      return retryResponse.data.properties["cmis:objectId"].value;
    } catch {
      LOG.error('[ERROR] [getOrCreateCompositionFolder] Failed to create or find folder', {
        composedFolderName,
        status: response.status || response.response?.status,
        message: response.message || response.response?.data?.message
      });
      req.reject(500, `Failed to create folder for composition: ${compositionName}`);
    }
  }

  async getParentId(attachments, req, upId) {
    if (this.isMultiCompositionEntity(attachments)) {
      const compositionName = this.getCompositionName(attachments);
      return this.getOrCreateCompositionFolder(attachments, req, upId, compositionName);
    }
    return this.getOrCreateFlatFolder(attachments, req, upId);
  }

  /**
   * folder strategy: /{entityId}
   * Used when an entity has exactly one Composition of Attachments.
   * @private
   */
  async getOrCreateFlatFolder(attachments, req, upId) {
    const { repositoryId } = getConfigurations();
    const folderIds = await getFolderIdForEntity(attachments, req, repositoryId, upId);
    let parentId = null;
    
    for (const folder of folderIds) {
      if (folder.folderId !== null) {
        parentId = folder.folderId;
        break;
      }
    }
    LOG.debug(`[DEBUG] [getOrCreateFlatFolder] repositoryId=${repositoryId} cachedFolderId=${parentId || 'none'}`);
    if (!parentId) {
      const destination = await this.getDestination(req, attachments);
      const folderId = await getFolderIdByPath(
        req,
        this.creds,
        attachments,
        upId,
        destination
      );
      if (folderId) {
        parentId = folderId;
      } else {
        const response = await createFolder(
          req,
          this.creds,
          attachments,
          upId,
          destination
        );
        if (response.status == 403 && response.response.data == userDoesNotHaveRequiredScope) {
          LOG.error('[ERROR] [getParentId] User not authorized to create folder');
          req.reject(403, userNotAuthorisedError);
        }
        parentId = response.data.succinctProperties["cmis:objectId"];
      }
    }
    return parentId;
  }

  async _preDeleteConflictingDeferredAttachment(req, draftAttachments, currentDraftRows, filename) {
    if (!filename) return;

    const { repositoryId } = getConfigurations();
    const activeEntityName = draftAttachments.name.replace(/\.drafts$/, '');
    const activeEntity = cds.model.definitions[activeEntityName];
    if (!activeEntity) return;

    const up_ = draftAttachments.keys.up_.keys[0].$generatedFieldName;
    const parentUpId = req.data[up_];
    if (!parentUpId) return;

    // Find saved (active) rows with the same filename in the same parent folder
    const activeRows = await cds.ql.SELECT.from(activeEntity)
      .columns('ID', 'url')
      .where({ [up_]: parentUpId, filename, repositoryId });

    if (!activeRows.length) return;

    // A saved row that is absent from the current draft list was deleted in this
    // draft session. Its CMIS deletion is deferred to Save, so the object still
    // exists in the repository and would cause a 409 on the new upload. Delete
    // it from CMIS now (the active DB row is left intact for discard safety).
    const draftIds = new Set(currentDraftRows.map(r => r.ID));
    const pendingDeletes = activeRows.filter(r => !draftIds.has(r.ID) && r.url);

    if (!pendingDeletes.length) return;

    const destination = await this.getDestination(req);
    for (const attachment of pendingDeletes) {
      LOG.info(`[INFO] [_preDeleteConflictingDeferredAttachment] Pre-deleting CMIS object to prevent 409 objectId=${attachment.url} filename=${filename}`);
      await deleteAttachmentsOfFolder(this.creds, destination, attachment.url);
    }
  }

  async isFileNameDuplicateInDrafts(data, req) {
    let fileNames = [];
    for (let index in data) {
      fileNames.push(data[index].filename);
    }
    const duplicates = this.filterDuplicates(fileNames);
    if (duplicates.length != 0) {
      LOG.warn(`[WARN] [isFileNameDuplicateInDrafts] Duplicate filenames detected: ${duplicates.join(', ')}`);
      req.reject(409, duplicateDraftFileErr(duplicates.join(", ")));
    }
  }

  async validateLinkName(data, linkNameInRequest, req) {
    const nameConstraint = isRestrictedCharactersInName(linkNameInRequest);
    if (nameConstraint) {
      LOG.warn(`[WARN] [validateLinkName] Restricted characters in link name: ${linkNameInRequest}`);
      req.reject(409, linkNameConstraintMessage([linkNameInRequest], "created"));
    }

    let fileNames = [];
    for (let index in data) {
      fileNames.push(data[index].filename);
    }
    fileNames.push(linkNameInRequest);
    const duplicates = this.filterDuplicates(fileNames);
    if (duplicates.length != 0) {
      LOG.warn(`[WARN] [validateLinkName] Duplicate link name detected: ${duplicates.join(', ')}`);
      req.reject(409, duplicateDraftFileErr(duplicates.join(", ")));
    }
  }

  filterDuplicates(fileNames) {
    return [
      ...new Set(
        fileNames.filter((value, index, self) => {
          return self.indexOf(value) !== index;
        })
      ),
    ];
  }

  async filterAttachments(req) {
    const { repositoryId } = getConfigurations();
    if (!req.query.SELECT.where) {
      req.query.SELECT.where = [];
    }

    if (req.query.SELECT.where.length > 0) {
      req.query.SELECT.where.push('and');
    }

    req.query.SELECT.where.push(
      { ref: ['repositoryId'] },
      '=',
      { val: repositoryId }
    );
  }

  async setRepository(req) {
    const attachments =
      cds.model.definitions[req.target.name];
    const { repositoryId } = getConfigurations(); // Fetch repositoryId from configurations
    await setRepositoryId(attachments, repositoryId)
  }

  async attachDeletionData(req) {
    if (this.getSDMCredentials()) {
    const attachmentCompositions = this.getAttachmentCompositions(req.target);
    LOG.debug(`[DEBUG] [attachDeletionData] entity=${req.target.name} event=${req.event} compositions=${attachmentCompositions.length}`);

    for (const compositionName of attachmentCompositions) {
      const attachments = cds.model.definitions[req.target.name + "." + compositionName];
      if (attachments) {
        const diffData = await req.diff();
        await this.processAttachmentDeletion(req, diffData, compositionName, attachments);
      }
    }
    }
  }

  async processAttachmentDeletion(req, diffData, compositionName, attachments) {
    // For DELETE events, ALWAYS get the folder ID first (even if no attachments to delete)
    // This ensures folder cleanup happens for entities with zero attachments
    if (req.event === "DELETE") {
      await this.addFolderToParentIdList(req, attachments);
    }
    
    // Now handle attachment deletion if there are any
    if (!diffData?.[compositionName]?.length) {
      return;
    }

    const deletedAttachments = this.extractDeletedAttachmentIds(diffData[compositionName]);

    if (deletedAttachments.length > 0) {
      await this.addAttachmentsToDeleteList(req, deletedAttachments, attachments);
    }
  }

  extractDeletedAttachmentIds(compositionData) {
    return compositionData
      .filter((object) => object._op === "delete")
      .map((attachment) => attachment.ID);
  }

  async addAttachmentsToDeleteList(req, deletedAttachments, attachments) {
    const attachmentsToDelete = await getURLsToDeleteFromAttachments(
      deletedAttachments,
      attachments
    );

    if (attachmentsToDelete.length > 0) {
      if (!req.attachmentsToDelete) {
        req.attachmentsToDelete = [];
      }
      req.attachmentsToDelete.push(...attachmentsToDelete);
    }
  }

  async addFolderToParentIdList(req, attachments) {
    const destination = await this.getDestination(req);

    if (this.isMultiCompositionEntity(attachments)) {
      // For multi-composition entities, look for /root/{entityId}_{compositionName}
      const compositionName = this.getCompositionName(attachments);
      const up_ = attachments.keys.up_.keys[0].$generatedFieldName;
      const idValue = up_.split("__")[1];
      const entityId = req.data[idValue];
      if (!entityId) return;
      const composedFolderName = `${entityId}_${compositionName}`;
      const { repositoryId } = getConfigurations();
      const getFolderByPathURL =
        this.creds.uri + "browser/" + repositoryId + "/root/" +
        composedFolderName + "?cmisselector=object";
      try {
        const response = await executeHttpRequest(
          destination, { method: 'GET', url: getFolderByPathURL }
        );
        const folderId = response.data.properties["cmis:objectId"].value;
        if (folderId) {
          if (!req.parentId) { req.parentId = []; }
          req.parentId.push(folderId);
        }
      } catch {
        // Folder doesn't exist — nothing to delete
      }
    } else {
      const folderId = await getFolderIdByIDAsPath(
        req,
        this.creds,
        destination,
        attachments
      );
      if (folderId) {
        if (!req.parentId) { req.parentId = []; }
        req.parentId.push(folderId);
      }
    }
  }

  async attachDraftDeletionData(req) {
    const baseEntityName = req.target.name.replace(/\.drafts$/, "");
    const baseEntity = cds.model.definitions[baseEntityName];
    if (!baseEntity) {
      return;
    }
    LOG.debug(`[DEBUG] [attachDraftDeletionData] entity=${baseEntityName} event=${req.event}`);
    const attachmentCompositions = this.getAttachmentCompositions({ name: baseEntityName });
    const diffData = req.event == "DELETE" ? await req.diff() : null;

    for (const compositionName of attachmentCompositions) {
      const draftAttachments = this.getDraftAttachmentsEntity(baseEntityName, compositionName);
      if (!draftAttachments) {
        continue;
      }

      const attachmentsToDeleteFromDraft = await this.collectDraftAttachmentDeletionUrls(req, draftAttachments);
      if (!this.shouldCollectDraftParentFolder(req, diffData, compositionName, attachmentsToDeleteFromDraft)) {
        continue;
      }

      const folderId = await this.resolveDraftParentFolderId(req, draftAttachments, compositionName);
      this.appendParentId(req, folderId);
    }
  }

  getDraftAttachmentsEntity(baseEntityName, compositionName) {
    return cds.model.definitions[baseEntityName + "." + compositionName + ".drafts"];
  }

  async collectDraftAttachmentDeletionUrls(req, draftAttachments) {
    const attachmentsToDeleteFromDraft = await getURLsToDeleteFromDraftAttachments(req.data.ID, draftAttachments);
    if (attachmentsToDeleteFromDraft?.length > 0) {
      if (!req.attachmentsToDelete) {
        req.attachmentsToDelete = [];
      }
      req.attachmentsToDelete.push(...attachmentsToDeleteFromDraft);
    }
    return attachmentsToDeleteFromDraft;
  }

  shouldCollectDraftParentFolder(req, diffData, compositionName, attachmentsToDeleteFromDraft) {
    return req.event == "DELETE" && diffData?.[compositionName]?.length == attachmentsToDeleteFromDraft?.length;
  }

  async resolveDraftParentFolderId(req, draftAttachments, compositionName) {
    const destination = await this.getDestination(req);
    if (this.isMultiCompositionEntity(draftAttachments)) {
      return this.getComposedDraftFolderId(req, draftAttachments, compositionName, destination);
    }
    return getFolderIdByIDAsPath(
      req,
      this.creds,
      destination,
      draftAttachments
    );
  }

  async getComposedDraftFolderId(req, draftAttachments, compositionName, destination) {
    const up_ = draftAttachments.keys.up_.keys[0].$generatedFieldName;
    const idValue = up_.split("__")[1];
    const entityId = req.data[idValue];
    if (!entityId) {
      return null;
    }

    const composedFolderName = `${entityId}_${compositionName}`;
    const { repositoryId } = getConfigurations();
    const getFolderByPathURL =
      this.creds.uri + "browser/" + repositoryId + "/root/" +
      composedFolderName + "?cmisselector=object";

    try {
      const response = await executeHttpRequest(
        destination, { method: 'GET', url: getFolderByPathURL }
      );
      return response.data.properties["cmis:objectId"].value;
    } catch {
      return null;
    }
  }

  appendParentId(req, folderId) {
    if (!folderId) {
      return;
    }
    if (!req.parentId) {
      req.parentId = [];
    }
    req.parentId.push(folderId);
  }

  async attachURLsToDeleteFromAttachmentsDraft(req) {
    let draftAttachments = cds.model.definitions[req.target.name];
    if(draftAttachments)  {
      const attachmentsToDeleteFromDraft = await getURLToDeleteFromDraftAttachments(req.data.ID, draftAttachments);
      if (attachmentsToDeleteFromDraft?.length > 0) {
        LOG.info(`[INFO] [attachURLsToDeleteFromAttachmentsDraft] Marking ${attachmentsToDeleteFromDraft.length} draft attachment(s) for deletion ID=${req.data.ID}`);
        req.attachmentsToDelete = attachmentsToDeleteFromDraft;
      }
      if (req?.attachmentsToDelete?.length > 0) {
      await this.deleteAttachmentsWithKeys(req.attachmentsToDelete, req);
      }
    }
  }

  async deleteAttachmentsWithKeys(records, req) {
    let failedReq = [],
      Ids = [];
    if (req?.attachmentsToDelete?.length > 0) {
      LOG.info(`[INFO] [deleteAttachmentsWithKeys] Deleting ${req.attachmentsToDelete.length} attachment(s)`);
       if (req?.parentId) {
        // Handle both single parentId and array of parentIds
        const destination = await this.getDestination(req);
        const parentIds = Array.isArray(req.parentId) ? req.parentId : [req.parentId];
        for (const parentId of parentIds) {
          await deleteFolderWithAttachments(this.creds, destination, parentId);
        }
      } else {
        const destination = await this.getDestination(req);
        const deletePromises = req.attachmentsToDelete.map(
          async (attachment) => {
            const deleteAttachmentResponse = await deleteAttachmentsOfFolder(
              this.creds,
              destination,
              attachment.url
            );
            const delData = await this.handleRequest(
              deleteAttachmentResponse,
              attachment.url
            );
            if (delData && Object.keys(delData).length > 0) {
              failedReq.push(delData.message);
              Ids.push(delData.ID);
            }
          }
        );
        // Execute all promises
        await Promise.all(deletePromises);
        let removeCondition = (obj) => Ids.includes(obj.ID);
        req.attachmentsToDelete = req.attachmentsToDelete.filter(
          (obj) => !removeCondition(obj)
        );
        let errorResponse = "";
        failedReq.forEach((attachment) => {
          errorResponse = errorResponse + "\n" + attachment;
        });
        if (errorResponse != "") req.info(200, errorResponse);
      }
    } else {
      if (req?.parentId) {
        // Handle both single parentId and array of parentIds
        const destination = await this.getDestination(req);
        const parentIds = Array.isArray(req.parentId) ? req.parentId : [req.parentId];
        for (const parentId of parentIds) {
          await deleteFolderWithAttachments(this.creds, destination, parentId);
        }
      }
    }
  }

  async onCreate(data, credentials, req, parentId) {
    let fileNames = [];
    const { repositoryId } = getConfigurations();
    const destination = await this.getDestination(req);
    await Promise.all(
      data.map(async (d) => {
        let response;
        try {
          response = await createAttachment(
            d,
            credentials,
            parentId,
            destination
          );
        } catch (error) {
          // Handle Axios errors from SDM (e.g., 409 for duplicates)
          LOG.error('[ERROR] [onCreate] createAttachment threw error', {
            filename: d.filename,
            status: error.response?.status,
            errorMessage: error.response?.data?.message,
            errorException: error.response?.data?.exception,
            isAxiosError: error.isAxiosError
          });
          // Convert axios error to response object for consistent handling
          response = {
            status: error.response?.status || 500,
            response: error.response
          };
        }
        
        if (response.status == 201) {
          d.folderId = parentId;
          d.url = response.data?.succinctProperties["cmis:objectId"];
          d.repositoryId = repositoryId;
          d.content = null;
          d.type = 'sap-icon://document';
          
          // For draft entities, use updateAttachmentInDraft
          // For non-draft entities, update directly using the ID
          if (req.target.isDraft) {
            await updateAttachmentInDraft(req, d);
          } else if (d.ID) {
            // Use UPDATE directly to work within the ambient transaction context
            try {
              await cds.ql.UPDATE(req.target)
                .set({ 
                  folderId: d.folderId, 
                  url: d.url, 
                  repositoryId: d.repositoryId,
                  status: "Clean", 
                  type: d.type 
                })
                .where({ ID: d.ID });
            } catch (updateError) {
              LOG.error('[ERROR] [onCreate] UPDATE failed for non-draft attachment', {
                ID: d.ID,
                error: updateError.message,
                stack: updateError.stack
              });
              throw updateError;
            }
          } else {
            LOG.warn('[WARN] [onCreate] No update performed - missing ID', {
              filename: d.filename,
              isDraft: req.target.isDraft
            });
          }
        } else {
          LOG.error('[ERROR] [onCreate] Upload failed', {
            filename: d.filename,
            status: response.status,
            errorMessage: response.response?.data?.message,
            errorException: response.response?.data?.exception
          });
          fileNames.push(d.filename);
          
          // For non-draft entities, delete the orphaned metadata record
          // that was created during the POST request before SDM upload failed
          if (!req.target.isDraft && d.ID) {
            try {
              await cds.ql.DELETE.from(req.target).where({ ID: d.ID });
            } catch (cleanupError) {
              LOG.error('[ERROR] [onCreate] Cleanup failed', {
                ID: d.ID,
                error: cleanupError.message
              });
            }
          }
          
          if(response.response.data.message == 'Malware Service Exception: Virus found in the file!'){
            LOG.warn('[WARN] [onCreate] Virus detected', { fileNames });
            req.reject(403, virusFileErr(fileNames));
          }
          else if(response.response.data.exception == "nameConstraintViolation"){
            const duplicateErrorMessage = duplicateFileErr(fileNames);
            LOG.warn('[WARN] [onCreate] Duplicate file detected', { 
              fileNames,
              sdmMessage: response.response.data.message,
              sdmException: response.response.data.exception,
              formattedErrorMessage: duplicateErrorMessage
            });
            req.reject(409, duplicateErrorMessage);
          }
          else if(response.status == 403 && response.response?.data?.exception === 'streamNotSupported'){
            LOG.warn('[WARN] [onCreate] Blocked MIME type', { fileNames, message: response.response?.data?.message });
            req.reject(403, mimeTypeInvalidError);
          }
          else if(response.status == 403){
            LOG.warn('[WARN] [onCreate] User not authorized', { fileNames });
             req.reject(403, userNotAuthorisedError);
          }
          else{
            LOG.error('[ERROR] [onCreate] Other upload error', { 
              fileNames,
              status: response.status,
              message: response.response?.data?.message
            });
            req.reject(otherFileErr(fileNames));
          }
        }
      })
    );
  }

  async openAttachment(req) {
    let attachments =
      cds.model.definitions[req.target.name];
    let attachmentId = { ID: req.req.url.match(attachmentIDRegex)[1] }
    LOG.debug(`[DEBUG] [openAttachment] attachmentId=${attachmentId.ID}`);
    let response = await getMetadataForOpenAttachment(attachmentId, attachments);
    let objectId = response?.url;
    if (response?.filename == null) {
      attachments = cds.model.definitions[req.target.name.replace(/\.drafts$/, "")];
      response = await getMetadataForOpenAttachment(attachmentId, attachments);
      objectId = response?.url;
    }
    if (response?.mimeType.toLowerCase() == "application/internet-shortcut") {
      LOG.info(`[INFO] [openAttachment] Opening link attachment ID=${attachmentId.ID} linkUrl=${response.linkUrl}`);

         const destination = await this.getDestination(req);
         const authresponse = await getAttachment(this.creds.uri, destination, objectId);
      if(authresponse == "Forbidden" || (authresponse && typeof authresponse === 'object' && authresponse.status === 403)){
    req.reject(403,userNotAuthorisedOpenLink);
      }
      return { value: response.linkUrl };
    } else {
      LOG.debug(`[DEBUG] [openAttachment] Non-link attachment ID=${attachmentId.ID} mimeType=${response?.mimeType}`);
      return { value: "None" };
    }
  }

  async handleCreateLinkAction(req) {
    const { repositoryId } = getConfigurations();
    let key = req.req.url.match(attachmentIDRegex)[1];
    const linkNameInRequest = req.data.name;

    LOG.info(`[INFO] [createLink] action called`, {
      repositoryId,
      entity: req.target?.name,
      key,
      linkName: linkNameInRequest,
      user: req.user?.id
    });

    await this.checkRepositoryType(req);

    const attachment = cds.model.definitions[req.target.name];

    // Verify the current user owns the parent draft (BOLA protection)
    const createOwner = await getDraftOwnerForParent(attachment, key);
    if (createOwner !== null && createOwner !== req.user.id) {
      LOG.warn(`[WARN] [handleCreateLinkAction] User ${req.user.id} attempted to create link in draft owned by ${createOwner}`);
      req.reject(403, userNotAuthorisedErrorLink);
      return;
    }

    const draftAttachments = await getDraftAttachmentsMetadataForLinkCreation(key, attachment, repositoryId);

    await this.validateLinkName(draftAttachments, linkNameInRequest, req);

    const linkToCreateInSDM = {
      filename: linkNameInRequest,
      mimeType: "application/internet-shortcut",
      repositoryId: repositoryId,
      linkUrl: req.data.url
    };


    await this.processLinkCreation(linkToCreateInSDM, attachment, req);

  }

  async processLinkCreation(linkToCreateInSDM, attachment, req) {
    const upIdKey = attachment.keys.up_.keys[0].$generatedFieldName;
    const upId = req.req.url.match(attachmentIDRegex)[1];

    LOG.info(`[INFO] [processLinkCreation] called`, {
      upIdKey,
      upId,
      linkToCreateInSDM
    });

    let parentId = await this.getParentId(attachment, req, upId);

    LOG.info(`[INFO] [processLinkCreation] parentId resolved`, {
      parentId
    });

    await this.createLink(
      linkToCreateInSDM,
      this.creds,
      req,
      parentId,
      upIdKey
    );

    LOG.info(`[INFO] [processLinkCreation] createLink completed`, {
      parentId,
      upIdKey,
      upId
    });
  }

  async createLink(linkToCreateInSDM, credentials, req, parentId, upIdKey) {
    const { repositoryId } = getConfigurations();
    const upId = req.req.url.match(attachmentIDRegex)[1];

    LOG.info(`[INFO] [createLink] called`, {
      linkToCreateInSDM,
      parentId,
      upIdKey,
      upId
    });

    // Process single link object
    const destination = await this.getDestination(req);
    const response = await createAttachment(
      linkToCreateInSDM,
      credentials,
      parentId,
      destination
    );

    LOG.info(`[INFO] [createLink] createAttachment response`, {
      status: response.status
    });

    if (response.status == 201) {
      const draftUUID = await getDraftAdministrativeData_DraftUUIDForUpId(req, upIdKey, upId);

      LOG.info(`[INFO] [createLink] draftUUID fetched`, {
        draftUUID: draftUUID[0]?.DraftAdministrativeData_DraftUUID
      });

      // Update the link in draft
      const updatedFields = {
        url: response.data?.succinctProperties['cmis:objectId'],
        repositoryId: repositoryId,
        folderId: parentId,
        status: "Clean",
        type: "sap-icon://internet-browser",
        [upIdKey]: upId,
        mimeType: "application/internet-shortcut",
        filename: req.data?.name,
        HasDraftEntity: false,
        HasActiveEntity: false,
        linkUrl: req.data?.url,
        DraftAdministrativeData_DraftUUID: draftUUID[0].DraftAdministrativeData_DraftUUID,
      };

      // Custom action bypasses srv.before hooks, so stamp the SDM technical
      // user directly into the draft row when the annotation is in effect.
      // Without this, CAP's managed aspect would persist req.user.id and the
      // UI would show the human name even though DI shows the client_id.
      if (isClientCredentialForced(req)) {
        const clientId = getSdmClientId();
        if (clientId) this._setManagedUser(updatedFields, 'CREATE', clientId);
      }

      LOG.info(`[INFO] [createLink] updating link in draft`, { updatedFields });

      await updateLinkInDraft(req, updatedFields);
    } else {
      const fileName = req.data?.name;
      if (response.response.data.exception == "nameConstraintViolation") {
        LOG.warn(`[WARN] [createLink] nameConstraintViolation`, { fileName, response: response.response.data });
        req.reject(409, duplicateFileErr([fileName]));
      } else if (response.status == 403) {
        LOG.warn(`[WARN] [createLink] user not authorised`, { user: req.user?.id, response: response.response.data });
        req.reject(403, userNotAuthorisedErrorLink);
      }
      else {
        LOG.error(`[ERROR] [createLink] other error`, { message: response?.response?.data?.message, response: response.response.data });
        req.reject(response?.response?.data?.message);
      }
    }
  }

  async handleEditLinkAction(req) {
    const attachmentId = req.req.url.match(attachmentIDRegex)[1];
    const attachmentsEntity = cds.model.definitions[req.target.name];
    const existingAttachment = await getAttachmentById(attachmentId, attachmentsEntity);
    LOG.info(`[INFO] [handleEditLinkAction] attachmentId=${attachmentId} found=${!!existingAttachment}`);

    if (!existingAttachment || !existingAttachment.url) {
      LOG.warn(`[WARN] [handleEditLinkAction] Link not found for attachmentId=${attachmentId}`);
      req.reject(404, editLinkNotFoundErr);
      return;
    }

    // Verify the current user owns the parent draft (BOLA protection)
    const upField = attachmentsEntity.keys?.up_?.keys?.[0]?.$generatedFieldName;
    const parentId = upField ? existingAttachment[upField] : null;
    if (parentId) {
      const owner = await getDraftOwnerForParent(attachmentsEntity, parentId);
      if (owner !== null && owner !== req.user.id) {
        LOG.warn(`[WARN] [handleEditLinkAction] User ${req.user.id} attempted to edit attachment owned by ${owner}`);
        req.reject(403, userNotAuthorisedErrorEditLink);
        return;
      }
    }

    const newLinkUrl = req.data.url;

    const filenameToUpdate = existingAttachment.filename.replace(/\.url$/, '');
    const objectIdToUpdate = existingAttachment.url;
    const destination = await this.getDestination(req, attachmentsEntity);
    const response = await editLink(objectIdToUpdate, filenameToUpdate, newLinkUrl, this.creds, destination);
    const status = response?.status || response?.code;

    if (status === 200 || status === 201) {
      let baselineUrl = existingAttachment.linkUrl;
      const attachmentKey = `${attachmentId}`;
      if (this.originalUrlMap.has(attachmentKey)) {
        baselineUrl = this.originalUrlMap.get(attachmentKey);
      } else {
        this.originalUrlMap.set(attachmentKey, baselineUrl);
      }

      const updatedFields = {
        ID: attachmentId,
        linkUrl: newLinkUrl,
        note: `__BASELINE_URL__:${baselineUrl}`
      };

      // Custom action bypasses srv.before hooks, so stamp the SDM technical
      // user directly. UPDATE event => modifiedBy only.
      if (isClientCredentialForced(req)) {
        const clientId = getSdmClientId();
        if (clientId) this._setManagedUser(updatedFields, 'UPDATE', clientId);
      }

      await editLinkInDraft(req, updatedFields);
      return {
        success: true,
        message: "Link edited successfully"
      };
    } else if (status === 403) {
      LOG.warn(`[WARN] [editLink] user not authorised`, { user: req.user?.id, response: response?.response?.data });
      req.reject(400, userNotAuthorisedErrorEditLink);
    } else {
      LOG.error(`[ERROR] [editLink] other error`, { message: response?.response?.data?.message, response: response.response.data });
      req.reject(response?.response?.data?.message);
    }
  }

  async handleDraftSaveForLinks(data, req) {
    const baseEntityName = req.target.name;
    const attachmentCompositions = this.getAttachmentCompositions({ name: baseEntityName });
    const parentId = req.data?.ID;
    const clientId = getSdmClientId();
    LOG.debug(`[DEBUG] [handleDraftSaveForLinks] entity=${baseEntityName} parentId=${parentId} compositions=${attachmentCompositions.length}`);

    for (const compositionName of attachmentCompositions) {
      const attachmentsEntityName = `${baseEntityName}.${compositionName}`;
      const attachmentsEntity = cds.model.definitions[attachmentsEntityName];
      if (!attachmentsEntity) continue;

      const upKey = attachmentsEntity.keys?.up_?.keys?.[0]?.$generatedFieldName || 'up__ID';

      // Fix mimeType for link attachments of this specific entity
      if (parentId) {
        await global.UPDATE(attachmentsEntityName)
          .set({ mimeType: 'application/internet-shortcut' })
          .where({
            [upKey]: parentId,
            linkUrl: { '!=': null },
            mimeType: { '!=': 'application/internet-shortcut' }
          });
      }

      // After draft activation, fix up createdBy/modifiedBy on the active
      // table:
      //   - Freshly activated rows (new uploads / new links): set BOTH
      //     createdBy and modifiedBy to client_id. createdBy is set here once
      //     and never touched again.
      //   - Pre-existing rows whose draft entry was edited under client
      //     credentials in this session: set ONLY modifiedBy to client_id.
      //     createdBy is intentionally left as-is.
      // Untouched rows (in draft only because the draft was opened, not
      // edited) are filtered out by the draft.modifiedBy === client_id check
      // captured in the snapshot.
      if (
        clientId &&
        parentId &&
        attachmentsEntity["@SDM.useClientCredential"] === true &&
        req._sdmSaveSnapshot?.[compositionName]
      ) {
        const { preExistingActiveIds, draftClientStampedIds } =
          req._sdmSaveSnapshot[compositionName];
        const draftIds = [...draftClientStampedIds];
        const freshlyActivated = draftIds.filter((id) => !preExistingActiveIds.has(id));
        const modifiedExisting = draftIds.filter((id) => preExistingActiveIds.has(id));

        if (freshlyActivated.length > 0) {
          await global.UPDATE(attachmentsEntityName)
            .set({ createdBy: clientId, modifiedBy: clientId })
            .where({ ID: { in: freshlyActivated } });
        }
        if (modifiedExisting.length > 0) {
          await global.UPDATE(attachmentsEntityName)
            .set({ modifiedBy: clientId })
            .where({ ID: { in: modifiedExisting } });
        }
      }

      await this.updateBaselinesForEntity(attachmentsEntityName);
    }
  }

  /**
   * Snapshot two ID sets per annotated attachment composition before draft
   * activation runs:
   *   1. preExistingActiveIds — rows already on the active table for this
   *      parent. Used to distinguish freshly activated rows from edits to
   *      pre-existing rows.
   *   2. draftClientStampedIds — rows in the draft table whose modifiedBy is
   *      client_id, i.e. the user actually touched them in this draft session
   *      under @SDM.useClientCredential. Untouched draft rows (the draft was
   *      opened but the row wasn't edited) are excluded so we don't bump
   *      modifiedBy on rows the user only looked at.
   * Stored on req._sdmSaveSnapshot[compositionName]. Only populated for
   * compositions whose target carries @SDM.useClientCredential: true.
   */
  async captureSaveSnapshot(req) {
    const clientId = getSdmClientId();
    if (!clientId) return;
    const baseEntityName = req.target.name;
    const parentId = req.data?.ID;
    if (!parentId) return;

    const attachmentCompositions = this.getAttachmentCompositions({ name: baseEntityName });
    if (attachmentCompositions.length === 0) return;

    req._sdmSaveSnapshot = {};
    for (const compositionName of attachmentCompositions) {
      const attachmentsEntityName = `${baseEntityName}.${compositionName}`;
      const attachmentsEntity = cds.model.definitions[attachmentsEntityName];
      if (!attachmentsEntity) continue;
      if (attachmentsEntity["@SDM.useClientCredential"] !== true) continue;

      const upKey = attachmentsEntity.keys?.up_?.keys?.[0]?.$generatedFieldName || 'up__ID';
      const draftEntityName = `${attachmentsEntityName}.drafts`;

      const activeRows = await global.SELECT.from(attachmentsEntityName)
        .columns('ID')
        .where({ [upKey]: parentId });

      const draftRows = cds.model.definitions[draftEntityName]
        ? await global.SELECT.from(draftEntityName)
            .columns('ID')
            .where({ [upKey]: parentId, modifiedBy: clientId })
        : [];

      req._sdmSaveSnapshot[compositionName] = {
        preExistingActiveIds: new Set(activeRows.map((r) => r.ID)),
        draftClientStampedIds: new Set(draftRows.map((r) => r.ID))
      };
    }
  }

  async updateBaselinesForEntity(attachmentsEntityName) {
    for (const [attachmentKey] of this.originalUrlMap.entries()) {
        const attachment = await global.SELECT.one.from(attachmentsEntityName)
          .where({
            ID: attachmentKey,
            mimeType: "application/internet-shortcut",
            note: { like: "__BASELINE_URL__:%" }
          });

        if (attachment) {
          this.originalUrlMap.set(attachmentKey, attachment.linkUrl);
          await global.UPDATE(attachmentsEntityName)
            .set({ note: null })
            .where({ ID: attachmentKey });
        }
    }
  }

  async handleDraftDiscardForLinks(req) {
    let parentId = req.data.ID;
    const baseEntityName = req.target.name.replace(/\.drafts$/, "");
    const baseEntity = cds.model.definitions[baseEntityName];
    if (!baseEntity) {
      return;
    }
    LOG.debug(`[DEBUG] [handleDraftDiscardForLinks] parentId=${parentId} entity=${baseEntityName}`);
    const attachmentCompositions = this.getAttachmentCompositions({ name: baseEntityName });



    for (const compositionName of attachmentCompositions) {
      const attachmentsEntityName = `${baseEntityName}.${compositionName}.drafts`;
      const attachmentsEntity = cds.model.definitions[attachmentsEntityName];
      if (!attachmentsEntity) {
        continue;
      }

      const upKey = attachmentsEntity.keys?.up_?.keys?.[0]?.$generatedFieldName || 'up__ID';
      const draftAttachments = await global.SELECT.from(attachmentsEntityName)
        .where({
          [upKey]: parentId,
          mimeType: "application/internet-shortcut",
          note: { like: "__BASELINE_URL__:%" }
        });

      for (const attachment of draftAttachments) {
        if (attachment.note?.startsWith("__BASELINE_URL__:")) {
          const baselineUrl = attachment.note.substring("__BASELINE_URL__:".length);

          if (baselineUrl && attachment.linkUrl !== baselineUrl) {
            LOG.info(`[INFO] [handleDraftDiscardForLinks] Reverting link ID=${attachment.ID} to baseline URL`);
            await this.revertLinkInSDM(attachment, baselineUrl, req, attachmentsEntity);
            const attachmentKey = `${attachment.ID}`;
            this.originalUrlMap.delete(attachmentKey);
          }
        }
      }
    }
  }

  async revertLinkInSDM(draftAttachment, originalLinkUrl, req, attachmentsEntity) {
    try {
      const filenameToUpdate = draftAttachment.filename.replace(/\.url$/, '');
      const objectIdToUpdate = draftAttachment.url;
      const destination = await this.getDestination(req, attachmentsEntity);

      await editLink(
        objectIdToUpdate,
        filenameToUpdate,
        originalLinkUrl,
        this.creds,
        destination
      );
    } catch (error) {
      LOG.error(`[FATAL] [revertLinkInSDM] error reverting link for attachment ${draftAttachment.ID}:`, error.message);
      throw error;
    }
  }

  async handleRequest(response, objectId) {
    let responseData = {},
      status = "";
    if (response.status != undefined) {
      status = response.status;
    } else status = response.response.status;
    switch (status) {
      case 404:
      case 200:
        break;
      default:
        responseData["ID"] = objectId;
        responseData["message"] = response.message;
        return responseData;
    }
  }

  /**
   * Get the malware scan status of an attachment
   * Required by @cap-js/attachments to validate attachment access
   * SDM plugin doesn't use malware scanning, so always returns clean status
   * @param {import('@sap/cds').Entity} Attachments - The attachment entity
   * @param {object} key - The key object with ID
   * @returns {Promise<{status: string, lastScan: Date}>} The scan status and last scan timestamp
   */
  // eslint-disable-next-line no-unused-vars
  async getStatus(_Attachments, _key) {
    // SDM doesn't use malware scanning - return clean status to satisfy API contract
    return { status: "Clean", lastScan: null };
  }

  /**
   * Handler for CREATE operations on non-draft attachments only
   * Draft entities skip this handler - uploads are handled by draftPutHandler
   * 
   * Note: Unlike attachments plugin which returns AttachmentsSrv.put() and bypasses
   * the default handler, this handler uploads to SDM then continues to let CAP's
   * default handler create the DB record with metadata.
   * 
   * @param {import('@sap/cds').Request} req - The request object
   */
  async nonDraftAttachmentCreateHandler(req) {
    // Skip if no content or if this is a draft entity (handled by draftPutHandler)
    if (!req.data.content || req.target.isDraft) return;

    LOG.info(`[INFO] [nonDraftAttachmentCreateHandler] event=${req.event} target=${req.target.name}`);
    const rawContentLength = req.req?.headers?.['content-length'] || req.headers?.['content-length'];
    const contentLengthNum = rawContentLength ? parseInt(rawContentLength, 10) : -1;

    this._rejectIfVirusScanLargeFile(req, contentLengthNum);
    await this.checkRepositoryType(req, contentLengthNum);

    // For PUT operations (content upload), fetch existing metadata from DB
    let filename = req.data.filename;
    let attachmentID = req.data.ID;
    let metadata = null;

    if (req.event === 'UPDATE' || req.event === 'PUT') {
      attachmentID = req.req?.url?.match(attachmentIDRegex)?.[1] ?? req.data.ID;

      metadata = await cds.ql.SELECT.one.from(req.target)
        .where({ ID: attachmentID });

      if (!metadata) {
        return req.reject(404, 'Attachment not found');
      }

      filename = metadata.filename;
      attachmentID = metadata.ID;

      for (const key in metadata) {
        if (key.startsWith('up_')) {
          req.data[key] = metadata[key];
        }
      }
    }

    if (isRestrictedCharactersInName(filename)) {
      return req.reject(409, nameConstrainErr([filename], "Upload"));
    }

    if (filename == null || filename.trim().length === 0) {
      return req.reject(400, emptyFileNameErr);
    }

    const parentId = await this.getParentId(req.target, req, undefined);

    const attachmentData = [{
      ...req.data,
      ID: attachmentID,
      filename: filename,
      content: req.data.content,
      contentLength: contentLengthNum,
    }];

    await this.onCreate(attachmentData, this.creds, req, parentId);

    const updatedRecord = await cds.ql.SELECT.one.from(req.target).where({ ID: attachmentID });
    if (updatedRecord) {
      req.data.url = updatedRecord.url;
      req.data.folderId = updatedRecord.folderId;
      req.data.repositoryId = updatedRecord.repositoryId;
      req.data.status = updatedRecord.status;
      req.data.type = updatedRecord.type;
    }

    req.data.content = null;
  }

  /**
   * Handler for direct UPDATE operations on non-draft attachment entities
   * Called on PATCH/UPDATE of attachment entity directly (e.g., Projects.references)
   * @param {import('@sap/cds').Request} req - The request object
   */
  async nonDraftAttachmentUpdateHandler(req) {
    // Skip if this is a draft entity
    if (req.target.isDraft) {
      return;
    }

    // Skip if this is a PUT /content operation (handled by nonDraftAttachmentCreateHandler)
    if (req.data.content) {
      return;
    }

    // Skip if filename is not being changed and no custom properties
    if (!('filename' in req.data) && Object.keys(req.data).length <= 1) {
      return;
    }

    LOG.info(`[INFO] [nonDraftAttachmentUpdateHandler] Updating attachment metadata target=${req.target.name} ID=${req.data.ID}`);
    // Get attachment entity definition
    const attachmentsEntity = cds.model.definitions[req.target.name];
    const attachmentID = req.data.ID;
    
    // Get current attachment from database
    const currentAttachment = await cds.ql.SELECT.one.from(req.target).where({ ID: attachmentID });
    
    if (!currentAttachment) {
      return req.reject(404, 'Attachment not found');
    }

    // Merge request data with current attachment for validation
    const attachmentToUpdate = { ...currentAttachment, ...req.data };

    // Get validation data
    const secondaryTypeProperties = getSecondaryTypeProperties(attachmentsEntity, attachmentToUpdate);
    const secondaryPropertiesWithInvalidDefinitions = getSecondaryPropertiesWithInvalidDefinition(
      attachmentsEntity,
      attachmentToUpdate
    );

    // Create context object matching the expected signature
    const context = {
      attachment: attachmentToUpdate,
      attachmentsEntity,
      filenameInSDM: currentAttachment.filename,
      compositionName: attachmentsEntity.name,
      secondaryProperties: {
        invalidDefinitions: secondaryPropertiesWithInvalidDefinitions,
        typeProperties: secondaryTypeProperties
      }
    };

    // Use the existing _updateAttachments method which handles all validation and SDM updates
    const failedReq = await this._updateAttachments(req, context);

    // Handle errors using req.reject (direct operation pattern)
    if (failedReq && failedReq.length > 0) {
      const error = failedReq[0];
      
      if (error.typeOfError === 'restricted characters') {
        req.reject(409, nameConstrainErr([error.name], "Update"));
      } else if (error.typeOfError === 'empty name') {
        req.reject(400, emptyFileNameErr);
      } else if (error.typeOfError === 'duplicate') {
        req.reject(409, duplicateFileErr([error.name]));
      } else if (error.typeOfError === 'no sdm roles') {
        req.reject(403, userNotAuthorisedError);
      } else if (error.typeOfError === 'not found') {
        req.reject(404, renameFileErr([error.name], getStatusCondition(404)));
      } else if (error.typeOfError === 'unsupported properties') {
        // Parse CMIS property IDs from error.details (comma-separated string)
        const cmisPropertyIds = error.details.split(',').map(name => name.trim());
        
        // For unsupported properties, we warn but don't reject (matches draft behavior)
        // The properties couldn't be updated, but the operation should still succeed
        const warningMessage = unsupportedPropertiesErrorMessage(cmisPropertyIds);
        req.warn(warningMessage);
        // Continue - don't reject, just warn
      } else if (error.typeOfError === 'bad request') {
        req.reject(500, error.message || renameOtherFilesErr([error.name], ['Update failed']));
      } else {
        req.reject(500, 'Update failed');
      }
    }
  }

  /**
   * Handles rename/metadata updates for non-draft entities
   * Called on UPDATE of parent entity (e.g., Documents)
   * Similar to draftEntityRenameHandler but for non-draft entities
   * 
   * Note: This handler updates metadata (filename, properties) in SDM. 
   * 
   * @param {import('@sap/cds').Request} req - The request object
   */
  async nonDraftEntityRenameHandler(req) {
    const { repositoryId } = getConfigurations();
    const attachmentsEntity = cds.model.definitions[req.target.name + ".attachments"];
    
    if (!attachmentsEntity) return;

    LOG.debug(`[DEBUG] [nonDraftEntityRenameHandler] entity=${req.target.name} repositoryId=${repositoryId}`);
    const updatedAttachments = await this._getUpdatedAttachments(req);
    if (!updatedAttachments || updatedAttachments.length === 0) return;

    const validationContext = this._prepareValidationContext(attachmentsEntity, updatedAttachments[0]);
    const allErrors = await this._processAttachmentUpdates(req, updatedAttachments, attachmentsEntity, validationContext);

    this._handleUpdateResults(req, repositoryId, allErrors, validationContext.propertyTitles);
  }

  /**
   * Extracts attachments that need to be updated from diff data
   * @private
   */
  async _getUpdatedAttachments(req) {
    const diffData = await req.diff();
    if (!diffData?.attachments?.length) return null;

    const updatedAttachments = diffData.attachments.filter(att => 
      !att._op || att._op === 'update'
    );

    return updatedAttachments.length > 0 ? updatedAttachments : null;
  }

  /**
   * Prepares validation context with property definitions
   * @private
   */
  _prepareValidationContext(attachmentsEntity, sampleAttachment) {
    return {
      propertyTitles: getPropertyTitles(attachmentsEntity, sampleAttachment),
      invalidDefinitions: getSecondaryPropertiesWithInvalidDefinition(attachmentsEntity, sampleAttachment),
      typeProperties: getSecondaryTypeProperties(attachmentsEntity, sampleAttachment)
    };
  }

  /**
   * Processes all attachment updates and collects errors
   * @private
   */
  async _processAttachmentUpdates(req, updatedAttachments, attachmentsEntity, validationContext) {
    const allErrors = [];

    for (const attachment of updatedAttachments) {
      const error = await this._processNonDraftAttachmentUpdate(
        req, 
        attachment, 
        attachmentsEntity, 
        validationContext
      );
      
      if (error) {
        allErrors.push(error);
      }
    }

    return allErrors;
  }

  /**
   * Processes a single non-draft attachment update
   * @private
   */
  async _processNonDraftAttachmentUpdate(req, attachment, attachmentsEntity, validationContext) {
    const currentAttachment = await this._fetchCurrentAttachment(
      attachmentsEntity, 
      attachment.ID, 
      validationContext.typeProperties
    );

    if (!currentAttachment) return null;

    const propertiesInDB = await getPropertiesForID(
      attachmentsEntity, 
      attachment.ID, 
      validationContext.typeProperties
    );

    const updatedSecondaryProperties = getUpdatedSecondaryProperties(
      attachment, 
      validationContext.typeProperties, 
      propertiesInDB
    );

    const newFilename = attachment.filename || currentAttachment.filename;

    // Validate filename
    const validationError = this.validateFilename(newFilename);
    if (validationError) return validationError;

    // Add filename to updates if changed
    if (currentAttachment.filename !== newFilename) {
      updatedSecondaryProperties["cmis:name"] = newFilename;
    }

    // Map note → cmis:description when changed
    const noteInDB = await this._getNoteFromDB(attachmentsEntity, attachment.ID);
    const noteInRequest = attachment.note ?? null;
    if (noteInRequest !== noteInDB) {
      updatedSecondaryProperties["cmis:description"] = noteInRequest;
    }

    // Update in SDM if there are changes
    if (Object.keys(updatedSecondaryProperties).length > 0) {
      return await this._updateAttachmentInSDM(
        req,
        currentAttachment,
        attachment,
        updatedSecondaryProperties,
        validationContext.invalidDefinitions,
        newFilename,
        attachmentsEntity
      );
    }

    return null;
  }

  /**
   * Fetches current attachment from database
   * @private
   */
  async _fetchCurrentAttachment(attachmentsEntity, attachmentID, secondaryTypeProperties) {
    const columns = ['filename', 'url', 'note', ...Object.keys(secondaryTypeProperties)];
    return await cds.ql.SELECT.one.from(attachmentsEntity)
      .where({ ID: attachmentID })
      .columns(...columns);
  }

  async _getNoteFromDB(attachmentsEntity, attachmentID) {
    const row = await cds.ql.SELECT.one.from(attachmentsEntity)
      .where({ ID: attachmentID })
      .columns('note');
    return row?.note ?? null;
  }

  /**
   * Updates attachment in SDM and maps response to error object
   * @private
   */
  async _updateAttachmentInSDM(req, currentAttachment, attachment, updatedProperties, invalidDefinitions, filename, attachmentsEntity) {
    try {
      const destination = await this.getDestination(req, attachmentsEntity);
      const responseCode = await updateAttachment(
        req, 
        { ...currentAttachment, ...attachment }, 
        this.creds, 
        destination, 
        updatedProperties, 
        invalidDefinitions
      );

      return this._mapResponseCodeToError(responseCode, filename);
    } catch (error) {
      return this._mapExceptionToError(error, filename);
    }
  }

  /**
   * Maps SDM response code to error object
   * @private
   */
  _mapResponseCodeToError(responseCode, filename) {
    switch (responseCode) {
      case 403:
        return { typeOfError: 'no sdm roles', name: filename };
      case 409:
        return { typeOfError: 'duplicate', name: filename };
      case 404:
        return { typeOfError: 'not found', name: filename };
      default:
        return null;
    }
  }

  /**
   * Maps exception to error object
   * @private
   */
  _mapExceptionToError(exception, filename) {
    if (exception.message.startsWith(unsupportedProperties)) {
      const unsupportedDetails = exception.message.substring(unsupportedProperties.length).trim();
      return { typeOfError: 'unsupported properties', details: unsupportedDetails };
    }
    
    return { typeOfError: 'bad request', name: filename, message: exception.message };
  }

  /**
   * Handles update results by clearing cache and displaying warnings
   * @private
   */
  _handleUpdateResults(req, repositoryId, allErrors, propertyTitles) {
    this.clearSecondaryPropertiesCache(repositoryId);

    const errorMessage = this.handleWarning(allErrors, propertyTitles);
    if (errorMessage.length !== 0) {
      req.warn(500, errorMessage);
    }
  }

  /**
   * Handler for non-draft attachment entity deletion
   * @param {import('@sap/cds').Request} req - The request object
   */
  async attachNonDraftAttachmentDeletionData(req) {
    if (!req.target?.["@_is_media_data"]) return;
    if (!req.subject) return;

    const attachments = await cds.ql.SELECT.from(req.subject).columns("url", "ID");
    if (attachments.length) {
      LOG.info(`[INFO] [attachNonDraftAttachmentDeletionData] Marking ${attachments.length} attachment(s) for deletion`);
      req.attachmentsToDelete = attachments.map(a => ({ ...a, target: req.target.name }));
    }
  }

  /**
   * When @SDM.useClientCredential is set on the attachment target, the file is
   * uploaded to SDM under the technical user (UAA clientid). To keep the plugin
   * DB consistent with what DMS/DI shows, we override createdBy/modifiedBy on
   * the request data so CAP's managed aspect doesn't fall back to the human
   * user. Runs as a before-hook for CREATE/UPDATE/PUT on the attachment entity
   * (and its drafts), and for SAVE on the parent entity (where we have to walk
   * the attachment compositions, since the annotation lives on the target).
   */
  applyClientCredentialUser(req) {
    const clientId = getSdmClientId();
    if (!clientId) return;

    // Direct attachment-target operations: req.target carries the annotation.
    if (isClientCredentialForced(req)) {
      this._setManagedUser(req.data, req.event, clientId);
      return;
    }

    // Parent SAVE: annotation lives on the composition target, not on req.target.
    if (req.event !== 'SAVE' && req.event !== 'CREATE' && req.event !== 'UPDATE') return;
    if (!req.target?.elements) return;

    for (const [elementName, element] of Object.entries(req.target.elements)) {
      if (element.type !== 'cds.Composition' || !element.target) continue;
      const targetDef = cds.model.definitions[element.target];
      if (!targetDef?.["@SDM.useClientCredential"]) continue;
      const rows = req.data?.[elementName];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        // Skip rows the user did not touch:
        //   - 'delete' rows shouldn't have managed fields written
        //   - 'read'   rows are included by CAP for reference / unchanged children;
        //              stamping modifiedBy here would falsely mark them as edited
        if (row?._op === 'delete' || row?._op === 'read') continue;
        this._setManagedUser(row, row?._op === 'update' ? 'UPDATE' : 'CREATE', clientId);
      }
    }
  }

  _setManagedUser(data, event, clientId) {
    if (!data || typeof data !== 'object') return;
    if (event === 'CREATE' || event === 'PUT') {
      data.createdBy = clientId;
    }
    data.modifiedBy = clientId;
  }

  registerHandlers(srv) {
    // First call the parent registerHandlers to ensure base functionality is registered
    if (super.registerHandlers) {
      super.registerHandlers(srv);
    }

    LOG.info(`[INFO] [registerHandlers] Registering SDM handlers for service=${srv.name}`);
    // Prevent duplicate registrations when one entity has multiple attachment compositions
    this._registeredEntityHandlers = this._registeredEntityHandlers || new Set();
    this._registeredTargetHandlers = this._registeredTargetHandlers || new Set();
    this._registeredGlobalActionHandlers = this._registeredGlobalActionHandlers || false;

    // Get all entities with attachments compositions
    Object.values(srv.entities).forEach((entity) => {
      for (let elementName in entity.elements) {
        if (elementName === "SiblingEntity") continue;
        const element = entity.elements[elementName], target = element._target;
        if (target?.["@_is_media_data"]) {
          // Register SDM-specific handlers for both draft and non-draft entities
          this.registerSDMHandlers(srv, entity, target);
        }
      }
    });
  }



  registerSDMHandlers(srv, entity, target) {
    // When @SDM.useClientCredential is set, override createdBy/modifiedBy with
    // the SDM technical user clientid so the plugin DB matches DMS/DI. Run
    // these first so they win against later managed-aspect defaults.
    const applyClientCred = this.applyClientCredentialUser.bind(this);
    srv.before(["CREATE", "UPDATE", "PUT"], target, applyClientCred);
    if (target.drafts) {
      srv.before(["CREATE", "UPDATE", "PUT"], target.drafts, applyClientCred);
    }
    if (entity.drafts) {
      // Draft activation: annotation lives on the composition target, so we
      // hook on the parent SAVE and walk compositions inside the handler.
      srv.before("SAVE", entity, applyClientCred);
    } else {
      // Non-draft parent UPDATE/CREATE may carry composition rows too.
      srv.before(["CREATE", "UPDATE"], entity, applyClientCred);
    }

    const entityKey = entity.name;
    const targetKey = target.name;

    // Register entity-level handlers exactly once per parent entity
    if (!this._registeredEntityHandlers.has(entityKey)) {
      this._registeredEntityHandlers.add(entityKey);

      // Handle DELETE and UPDATE for both draft and non-draft entities
      srv.before(
        ["DELETE","UPDATE"],
        entity,
        this.attachDeletionData.bind(this)
      );

      // Handle DELETE for draft entities
      if (entity.drafts) {
        srv.before(
          ["DELETE"],
          entity.drafts,
          this.attachDraftDeletionData.bind(this)
        );
      }

      // Draft-specific handlers
      if (entity.drafts) {
        srv.before("DELETE", entity.drafts, this.handleDraftDiscardForLinks.bind(this));
        // Snapshot existing attachment IDs BEFORE activation so the after-SAVE
        // stamp can target only freshly activated rows. Registered before the
        // rename handler so req._sdmSaveSnapshot is populated for everything
        // downstream that runs in the SAVE flow.
        srv.before("SAVE", entity, this.captureSaveSnapshot.bind(this));
        srv.after("SAVE", entity, this.handleDraftSaveForLinks.bind(this));
        srv.before("SAVE", entity, this.draftEntityRenameHandler.bind(this));
      } else {
        // Non-draft rename/update handler
        srv.before("UPDATE", entity, this.nonDraftEntityRenameHandler.bind(this));
      }

      srv.after(
        ["DELETE","UPDATE"],
        entity.drafts ? [entity, entity.drafts] : [entity],
        this.deleteAttachmentsWithKeys.bind(this)
      );
    }

    // Register target-level handlers once per attachment composition entity
    if (!this._registeredTargetHandlers.has(targetKey)) {
      this._registeredTargetHandlers.add(targetKey);

      // Handle DELETE on attachment entity (draft and non-draft)
      if (target.drafts) {
        srv.before(["DELETE"], target.drafts, this.attachURLsToDeleteFromAttachmentsDraft.bind(this));
      }

      // Handle direct DELETE on attachment entity
      srv.before(
        "DELETE",
        target,
        this.attachNonDraftAttachmentDeletionData.bind(this)
      );

      // Repository filtering and settings (both draft and non-draft)
      const targets = target.drafts ? [target, target.drafts] : [target];
      srv.before("READ", targets, this.setRepository.bind(this));
      srv.before("READ", targets, this.filterAttachments.bind(this));

      // Handle PUT for draft attachments
      if (target.drafts) {
        srv.before(
          "PUT",
          target.drafts,
          this.draftAttachmentUploadHandler.bind(this)
        );
      } else {
        // Handle PUT for non-draft attachments (content upload)
        srv.before(
          "PUT",
          target,
          this.nonDraftAttachmentCreateHandler.bind(this)
        );
      }

      // Handle CREATE for non-draft attachments
      srv.before(
        "CREATE",
        target,
        this.nonDraftAttachmentCreateHandler.bind(this)
      );

      // Handle direct UPDATE/PATCH on non-draft attachment entity
      srv.before(
        "UPDATE",
        target,
        this.nonDraftAttachmentUpdateHandler.bind(this)
      );

      srv.after(
        "DELETE",
        target,
        this.deleteAttachmentsWithKeys.bind(this)
      );
    }

    // Register service-level action handlers once
    if (!this._registeredGlobalActionHandlers) {
      this._registeredGlobalActionHandlers = true;

      // Handler for custom action 'openAttachment'
      srv.on('openAttachment', async (req) => {
        return this.openAttachment(req);
      });
      // Handler for custom action 'createLink'
      srv.on('createLink', async (req) => {
        return this.handleCreateLinkAction(req);
      });
      // Handler for custom action 'editLink'
      srv.on('editLink', async (req) => {
        return this.handleEditLinkAction(req);
      });
    }
  }
};
