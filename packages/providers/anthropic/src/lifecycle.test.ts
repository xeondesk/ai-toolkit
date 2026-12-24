import { runProviderLifecycleConformanceTests } from '@ai-toolkit/provider/conformance';
import { anthropicLifecycle } from './lifecycle';

runProviderLifecycleConformanceTests(anthropicLifecycle);
