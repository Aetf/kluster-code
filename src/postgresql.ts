import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";

import { NamespaceProbe, HelmChart } from "#src/utils";

interface CloudNativePgArgs {
}

export class CloudNativePg extends pulumi.ComponentResource<CloudNativePgArgs> {
    public readonly chart: HelmChart;

    constructor(name: string, args: CloudNativePgArgs, opts?: pulumi.ComponentResourceOptions) {
        super('kluster:CloudNativePg', name, args, opts);

        const namespace = new NamespaceProbe(`${name}-probe`, { parent: this }).namespace;

        this.chart = new HelmChart(name, {
            namespace,
            chart: "cloudnative-pg",
            values: {
                resources: {
                    requests: { cpu: "10m", memory: "128Mi" },
                    // Startup (cache sync, webhook TLS) is bursty. At a 20m
                    // cap the container was throttled hard enough that the
                    // 1s probe on its HTTPS /readyz timed out, so the startup
                    // probe killed it before it was up: a CrashLoopBackOff
                    // that fed itself, since every restart is another startup.
                    // Working set peaks near 115Mi, too close to 128Mi.
                    limits: { cpu: "500m", memory: "256Mi" },
                },

            }
        }, { parent: this });
    }
}

