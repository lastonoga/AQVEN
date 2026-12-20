import { AqvenConfigError, type AqvenErrorOptions } from "@aqven/core";

export class DatabaseConfigError extends AqvenConfigError {
	readonly url?: string;

	constructor(message: string, url?: string, options?: AqvenErrorOptions) {
		super(message, { code: "database_config_error", ...options });
		this.url = url;
	}
}
