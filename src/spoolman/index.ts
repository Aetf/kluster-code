import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as kx from "@pulumi/kubernetesx";

import { ConfigMap, SealedSecret, serviceFromDeployment } from "#src/utils";
import { Serving } from "#src/serving";
import * as crds from "#src/crds";
import { versions } from "#src/config";
import { juicefsColocationAffinity } from "#src/juicefs";

interface SpoolmanArgs {
    serving: Serving,
    host: pulumi.Input<string>,
}

/**
 * Internal SMTP relay to consolidate email settings
 */
export class Spoolman extends pulumi.ComponentResource<SpoolmanArgs> {
    public port: pulumi.Output<number>;
    public address: pulumi.Output<string>;

    constructor(name: string, args: SpoolmanArgs, opts?: pulumi.ComponentResourceOptions) {
        super('kluster:spoolman', name, args, opts);

        this.port = pulumi.output(8000);

        const dataPv = args.serving.base.createLocalStoragePVC(`${name}`, {
            storageClassName: args.serving.base.jfsStorageClass.metadata.name,
            resources: {
                requests: {
                    storage: "1Gi"
                }
            }
        }, { parent: this });

        const pb = new kx.PodBuilder({
            // Don't expose env vars for services in the same namespace
            // See https://github.com/Donkie/Spoolman/issues/647#issuecomment-2730793211
            enableServiceLinks: false,
            containers: [{
                name,
                image: versions.image.spoolman,
                resources: {
                    requests: { cpu: "10m", memory: "80Mi" },
                    //limits: { cpu: "10m", memory: "80Mi" },
                },
                ports: {
                    http: this.port,
                },
                env: {
                    'SPOOLMAN_PORT': pulumi.interpolate`${this.port}`,
                    'EXTERNAL_DB_URL': 'https://donkie.github.io/SpoolmanDB/',
                },
                volumeMounts: [
                    {
                        name: dataPv.metadata.name,
                        mountPath: "/home/app/.local/share/spoolman",
                        mountPropagation: "HostToContainer",
                    },
                ],
            }],
            volumes: [
                {
                    name: dataPv.metadata.name,
                    persistentVolumeClaim: {
                        claimName: dataPv.metadata.name,
                    },
                },
            ],
            affinity: juicefsColocationAffinity(),
        });

        const deployment = new kx.Deployment(name, {
            metadata: {
                annotations: {
                    "reloader.stakater.com/search": "true"
                }
            },
            spec: pb.asDeploymentSpec({
                // The application serves from the next-generation cluster
                // (Aetf/kluster), so this Deployment runs no pod; its claim
                // stays for the way back.
                replicas: 0,
            }),
        }, { parent: this });

        const service = serviceFromDeployment(name, deployment, {
            metadata: {
                name,
            },
        });

        args.serving.createFrontendService(name, {
            host: args.host,
            targetService: service,
            enableAuth: true,
            enableMTls: false,
        });

        // Also a lan service without auth and proxy for printers to connect
        // directly
        const lanService = new kx.Service(`${name}-lan`, {
            metadata: {
                name: `${name}-lan`,
                labels: {
                    'svccontroller.k3s.cattle.io/lbpool': 'homelan',
                },
                annotations: {
                    // Don't wait for the service to be ready since this is
                    // created first.
                    'pulumi.com/skipAwait': 'true',
                }
            },
            spec: {
                type: 'LoadBalancer',
                ports: [
                    { name: 'http', port: this.port, },
                ],
                allocateLoadBalancerNodePorts: false,
                selector: {
                    app: name,
                },
            },
        }, { parent: this, deleteBeforeReplace: true });

        this.address = pulumi.interpolate`${service.metadata.name}.${service.metadata.namespace}`;
    }
}
