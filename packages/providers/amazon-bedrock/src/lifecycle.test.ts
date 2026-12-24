import { runProviderLifecycleConformanceTests } from '@ai-toolkit/provider/conformance';
import { amazonBedrockLifecycle } from './lifecycle';

runProviderLifecycleConformanceTests(amazonBedrockLifecycle);
