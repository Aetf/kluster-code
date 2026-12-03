import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";
import * as kx from "@pulumi/kubernetesx";

import * as crds from "#src/crds";
import { NamespaceProbe, HelmChart, SealedSecret } from "#src/utils";
import LocalPathProvisioner from "#src/local-path";
import { JuiceFs } from "#src/juicefs";

import { FrontendCertificate, FrontendCertificateArgs, BackendCertificate, BackendCertificateArgs } from "./certs";
import { nodes, Nodes } from "./nodes";

export { Nodes } from "./nodes";

export const CertificateCRD = "apiextensions.k8s.io/v1/CustomResourceDefinition::certificates.cert-manager.io";
export const ClusterIssuerCRD = "apiextensions.k8s.io/v1/CustomResourceDefinition::clusterissuers.cert-manager.io";
export const SealedSecretCRD = "apiextensions.k8s.io/v1/CustomResourceDefinition::sealedsecrets.bitnami.com";

export interface BaseClusterArgs {
    isSetupSecrets: boolean,
}

/**
 * The base cluster with PVs and PKI infrastructure
 */

export class BaseCluster extends pulumi.ComponentResource<BaseClusterArgs> {
    private readonly sealedSecret: HelmChart;
    private readonly certManager!: HelmChart;
    private readonly reloader!: HelmChart;
    private readonly nfd!: HelmChart;
    private readonly descheduler!: HelmChart;

    public readonly nodes: Nodes;
    public readonly rootIssuer!: crds.cert_manager.v1.ClusterIssuer;
    public readonly letsencryptIssuer!: crds.cert_manager.v1.ClusterIssuer;
    public readonly letsencryptStagingIssuer!: crds.cert_manager.v1.ClusterIssuer;

    public readonly localStorageClass!: k8s.storage.v1.StorageClass;
    public readonly localStableStorageClass!: k8s.storage.v1.StorageClass;
    public readonly localScratchStorageClass!: k8s.storage.v1.StorageClass;
    public readonly jfsStorageClass!: pulumi.Output<k8s.storage.v1.StorageClass>;

    constructor(name: string, args: BaseClusterArgs, opts?: pulumi.ComponentResourceOptions) {
        super("kluster:BaseCluster", name, args, opts);

        this.nodes = nodes;

        const namespace = new NamespaceProbe(`${name}-probe`, { parent: this }).namespace;

        this.sealedSecret = new HelmChart("sealed-secrets-controller", {
            namespace,
            chart: "sealed-secrets",
        }, { parent: this });

        if (args.isSetupSecrets) {
            return;
        }

        this.certManager = new HelmChart("cert-manager", {
            namespace,
            chart: "cert-manager",
            values: {
                installCRDs: true,
                // this is a helm post-hook that waits for the webhook to be ready,
                // no need in pulumi
                startupapicheck: {
                    enabled: false,
                },
                extraArgs: [
                    // When this flag is enabled, secrets will be automatically removed when the certificate resource is deleted
                    '--enable-certificate-owner-ref=true',
                ]
            }
        }, { parent: this });

        const lpp = new LocalPathProvisioner("local-path-provisioner", {
            storageClass: "local-path",
            path: "/mnt/storage/k8s-storage",
            // A zfs dataset on the HDD pool (nas/scratch, quota-bounded), kept
            // off the root nvme that etcd lives on.
            scratchStorageClass: "local-path-scratch",
            scratchPath: "/var/lib/scratch",
        }, { parent: this });
        this.localStorageClass = lpp.storageClass;
        this.localStableStorageClass = lpp.storageClassStable;
        this.localScratchStorageClass = lpp.storageClassScratch;

        const jfs = new JuiceFs("juicefs", {
            namespace,
            storageClass: "juicefs",
            metadataStorageClass: lpp.storageClassStable.metadata.name,
        }, { parent: this });
        this.jfsStorageClass = jfs.storageClass;

        this.rootIssuer = this.setupPrivateCA(name);
        [this.letsencryptIssuer, this.letsencryptStagingIssuer] = this.setupLetsEncrypt();

        this.reloader = new HelmChart("reloader", {
            namespace,
            chart: "reloader",
            version: "0.0.129",
        }, { parent: this });

        this.nfd = new HelmChart("nfd", {
            namespace,
            chart: "node-feature-discovery",
            values: {
                tls: {
                    // Disable tls for now, the k8s built-in gRPC probe doesn't
                    // support tls properly yet.
                    // https://github.com/kubernetes/enhancements/issues/4939
                    enable: false,
                    certManager: true,
                }
            }
        }, { parent: this });

        // Deletes pods that an eviction or a failed device allocation left in
        // phase Failed. Kubernetes keeps them until the cluster holds 12500
        // terminated pods, so their controller has long replaced them while
        // they keep KubePodNotReady firing. The run interval stays under that
        // alert's 15m `for`, so a leftover pod is gone before it alerts; the
        // eviction itself alerts through KubeNodeEviction / KubeNodePressure.
        this.descheduler = new HelmChart("descheduler", {
            namespace,
            chart: "descheduler",
            values: {
                kind: "CronJob",
                schedule: "*/10 * * * *",
                successfulJobsHistoryLimit: 1,
                failedJobsHistoryLimit: 1,
                activeDeadlineSeconds: 300,
                resources: {
                    requests: { cpu: "10m", memory: "64Mi" },
                    limits: { cpu: "200m", memory: "256Mi" },
                },
                // Replaces the chart's default profile wholesale: that one
                // rebalances and evicts running pods, which is not wanted here.
                deschedulerPolicy: {
                    profiles: [{
                        name: "remove-failed",
                        pluginConfig: [{
                            name: "DefaultEvictor",
                            args: {
                                podProtections: {
                                    // The only pods this profile touches have
                                    // already failed, so the protections that
                                    // guard running pods from disruption (local
                                    // storage, system-critical priority) would
                                    // only stop the cleanup.
                                    defaultDisabled: ["PodsWithLocalStorage", "SystemCriticalPods"],
                                },
                            },
                        }, {
                            name: "RemoveFailedPods",
                            args: {
                                reasons: ["Evicted", "UnexpectedAdmissionError"],
                                // a failed Job pod is the record of why the
                                // Job failed; Jobs prune their own history
                                excludeOwnerKinds: ["Job"],
                            },
                        }],
                        plugins: {
                            deschedule: { enabled: ["RemoveFailedPods"] },
                        },
                    }],
                },
            },
        }, { parent: this });

        // The cluster resolves every name from public resolvers. Its nodes
        // span the home and the VPS, and the VPS has no route to the home's
        // `lan` addresses that the home's resolvers answer with, so a name
        // resolves here as it does on the internet (rfc-008 §3.5,
        // https://github.com/Aetf/kluster/blob/main/docs/rfc/rfc-008-workload-migration.md).
        // k3s's packaged Corefile imports `*.override` from this optional
        // ConfigMap into its `.:53` block ahead of its own
        // `forward . /etc/resolv.conf`, and CoreDNS evaluates a block's
        // `forward` plugins in the order they are listed, so this one answers
        // every name; its `reload` plugin picks the file up without a
        // restart. k3s's own `coredns` ConfigMap is not edited: k3s rewrites
        // it from its packaged manifest on every start.
        new k8s.core.v1.ConfigMap("coredns-custom", {
            metadata: {
                name: "coredns-custom",
                namespace: "kube-system",
            },
            data: {
                "upstream.override": "forward . 1.1.1.1 9.9.9.9",
            },
        }, { parent: this, deleteBeforeReplace: true });
    }

    protected async initialize(args: pulumi.Inputs): Promise<BaseClusterArgs> {
        return args as BaseClusterArgs;
    }

    /**
     * Setup a private CA issuer using self-signed certificate
     */
    private setupPrivateCA(name: string): crds.cert_manager.v1.ClusterIssuer {
        const bootstrap = new crds.cert_manager.v1.ClusterIssuer(`${name}-ca-bootstrap`, {
            spec: {
                selfSigned: {}
            }
        }, { parent: this, dependsOn: [this.certManager.resources[ClusterIssuerCRD]] });

        const certName = `${name}-ca`;
        const ca = new crds.cert_manager.v1.Certificate(certName, {
            spec: {
                isCA: true,
                commonName: certName,
                secretName: certName,
                issuerRef: {
                    // the extra shenanigans is necessary because we need to
                    // assert the name is not undefined, which isn't the case
                    // with auto lifting `bootstrap.metadata.name`
                    name: pulumi.output(bootstrap.metadata).apply(md => md.name!),
                    kind: bootstrap.kind,
                },
                privateKey: {
                    algorithm: "ECDSA",
                    size: 256
                },
            }
        }, { parent: this, dependsOn: [this.certManager.resources[CertificateCRD]] });
        return new crds.cert_manager.v1.ClusterIssuer(certName, {
            metadata: {
                name: certName,
            },
            spec: {
                ca: {
                    secretName: certName,
                }
            }
        }, { parent: this, dependsOn: [this.certManager.resources[ClusterIssuerCRD]], deleteBeforeReplace: true });
    }

    /**
     * Setup let's encrypt issuer
     */
    private setupLetsEncrypt(): crds.cert_manager.v1.ClusterIssuer[] {
        // cloudflare API token for letsencrypt dns challenge
        // the API token should have the following settings
        // Permissions:
        // * Zone - DNS - Edit
        // * Zone - Zone - Read
        // Zone Resources:
        // * Include - All Zones
        const key = 'token';
        const cloudflare_api_token = new SealedSecret('cloudflare-api-token', {
            spec: {
                encryptedData: {
                    [key]: "AgCQHt140MhzcaBmIOoFhragr7KQWM/2G/SsZrsNOH2I3NvNP5s9mHs2/IFiefauoTUoH4Nf04qUuRWQlYz+K558fWQSA2J3LRRT8aJ2hNKZfQVHFZH67+gr4qoCGLEcVF0CWJ8a+eJQOtOq2WOj5jBbyfYW64jGvGy3BOghfba3pcqseO62eWnWEu0kJLTLY5Av8Lq36WsewexAHRlCidQli8QqgMwpXFhyNzPXVe0FyscdfesvTfYFPP52j4Cu3xG05SDRaxb1Ynq+9dVCgtqtxnDtU13QU0TgZQv0i6ndnhtsh6faivADnowzRCfimrDcbdQqvAFYJv/2rJQjiafg48rrjWEcHKbUj3GESWe5RetJouzyaPl2/9Rt5SlN6IM1xS+q8TBf74eSLZ6GfpAf/s+pPKBW5wMONShuiLvFXx5wuLVN/WPm5w62j8Qs+ko16cpHpOk6oVBeKlFb2pjddm63/4oOaRRs2k3tMwaCBClYDwXgQvojR9p0vxm++v24HAGKuzaGBcxsUj3QEB4B9J0SF9B92HcJ8bZrjBduGRDP1lEn8LU+zdRmAZEErO52twgyh1xhz6KrWx4OMrHGZCUxkAdKq+QiveySPwHAle/swn0LkOufecmvPxMVvhh4uwrx0o6zCyfzpNsTC2PTaNX/1ef+Ber+/ytMfCD2zqXoJVbFB+1OS6fyW8daoZVfU2Vz5FvRTy+iCLeT/Dk1euQr4NpmRAPgurs0myBAyU98o8MhrrIH",
                },
            }
        }, { parent: this, dependsOn: [this.sealedSecret.resources[SealedSecretCRD]] });

        return ['', '-staging'].map(stage => new crds.cert_manager.v1.ClusterIssuer(`letsencrypt${stage}`, {
            metadata: {
                name: `letsencrypt${stage}`
            },
            spec: {
                acme: {
                    email: "aetf@unlimited-code.works",
                    server: `https://acme${stage}-v02.api.letsencrypt.org/directory`,
                    privateKeySecretRef: {
                        name: `letsencrypt${stage}-account-key`
                    },
                    solvers: [
                        {
                            dns01: {
                                cloudflare: {
                                    email: "7437103@gmail.com",
                                    apiTokenSecretRef: cloudflare_api_token.asSecretKeyRef(key)
                                }
                            }
                        }
                    ]
                }
            }
        }, { parent: this, dependsOn: [this.certManager.resources[ClusterIssuerCRD]], deleteBeforeReplace: true }));
    }

    public createFrontendCertificate(main: string, args: FrontendCertificateArgs, opts?: pulumi.CustomResourceOptions): FrontendCertificate {
        return new FrontendCertificate(main, {
            base: this,
            ...args,
        }, {
            parent: this,
            ...opts,
        });
    }

    public createBackendCertificate(certName: string, args: BackendCertificateArgs, opts?: pulumi.CustomResourceOptions): BackendCertificate {
        return new BackendCertificate(certName, {
            base: this,
            ...args,
        }, {
            parent: this,
            ...opts,
        });
    }

    public createLocalStoragePVC(
        name: string,
        spec: pulumi.Input<k8s.types.input.core.v1.PersistentVolumeClaimSpec>,
        opts?: pulumi.CustomResourceOptions
    ): kx.PersistentVolumeClaim {
        return new kx.PersistentVolumeClaim(name, {
            metadata: {
                annotations: {
                    // the pvc will be pending because of WaitForFirstConsumer
                    // so don't wait for it in pulumi
                    // see https://github.com/pulumi/pulumi-kubernetes/issues/895
                    "pulumi.com/skipAwait": "true"
                }
            },
            spec: {
                storageClassName: this.localStorageClass.metadata.name,
                accessModes: [
                    'ReadWriteOnce',
                ],
                resources: {
                    requests: {
                        storage: "1Gi"
                    }
                },
                ...spec,
            }
        }, {
            parent: this,
            protect: true,
            ...opts ?? {}
        });
    }
}
