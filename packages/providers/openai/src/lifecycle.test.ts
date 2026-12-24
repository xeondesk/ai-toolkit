import { runProviderLifecycleConformanceTests } from '@ai-toolkit/provider/conformance';
import { openaiLifecycle } from './lifecycle';

runProviderLifecycleConformanceTests(openaiLifecycle);
