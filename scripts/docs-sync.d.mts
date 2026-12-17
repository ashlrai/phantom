export interface DocsSyncOptions {
  check?: boolean;
  external?: boolean;
  surfaces?: string[] | null;
}

export interface DocsSyncReport {
  ok: boolean;
  check: boolean;
  surfaces: {
    id: string;
    status: 'clean' | 'drift' | 'updated' | 'error';
    files: string[];
    detail?: string;
  }[];
}

export function docsSync(root?: string, options?: DocsSyncOptions): DocsSyncReport;
export function main(args?: string[]): void;
