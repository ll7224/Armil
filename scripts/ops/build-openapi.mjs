import { writeFileSync } from 'node:fs';
import { generateOpenApi, openApiAsset } from '../../dist/task-center/openapi-asset.js';

writeFileSync(openApiAsset, generateOpenApi().compressed);
