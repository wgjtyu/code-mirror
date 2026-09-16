export namespace agent {
	
	export class Config {
	    cloudUrl: string;
	    deviceId: string;
	    deviceToken: string;
	    backendKind: string;
	    opencodePath: string;
	    opencodeHost: string;
	    portBase: number;
	    workspaceRoots: string[];
	    updateUrl: string;
	    autoUpdate: boolean;
	    piApprovalReviewerEnabled: boolean;
	    piApprovalReviewerProviderId: string;
	    piApprovalReviewerModelId: string;
	
	    static createFrom(source: any = {}) {
	        return new Config(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.cloudUrl = source["cloudUrl"];
	        this.deviceId = source["deviceId"];
	        this.deviceToken = source["deviceToken"];
	        this.backendKind = source["backendKind"];
	        this.opencodePath = source["opencodePath"];
	        this.opencodeHost = source["opencodeHost"];
	        this.portBase = source["portBase"];
	        this.workspaceRoots = source["workspaceRoots"];
	        this.updateUrl = source["updateUrl"];
	        this.autoUpdate = source["autoUpdate"];
	        this.piApprovalReviewerEnabled = source["piApprovalReviewerEnabled"];
	        this.piApprovalReviewerProviderId = source["piApprovalReviewerProviderId"];
	        this.piApprovalReviewerModelId = source["piApprovalReviewerModelId"];
	    }
	}

}

export namespace main {

	export class PiReviewerModelOption {
	    providerId: string;
	    providerName?: string;
	    modelId: string;
	    name?: string;

	    static createFrom(source: any = {}) {
	        return new PiReviewerModelOption(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.providerId = source["providerId"];
	        this.providerName = source["providerName"];
	        this.modelId = source["modelId"];
	        this.name = source["name"];
	    }
	}

	export class UpdateCheckResult {
	    status: string;
	
	    static createFrom(source: any = {}) {
	        return new UpdateCheckResult(source);
	    }
	
	    constructor(source: any = {}) {
	        if ('string' === typeof source) source = JSON.parse(source);
	        this.status = source["status"];
	    }
	}

}

