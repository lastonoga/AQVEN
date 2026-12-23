"use client";

import { cn } from "cn";
import {
	ArrowRight,
	Book,
	Bot,
	CheckSquare,
	ChevronDown,
	Coins,
	HeartPulse,
	Layers,
	Menu,
	Monitor,
	Sunset,
	Trees,
	Workflow,
	Zap,
} from "lucide-react";

import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetTrigger,
} from "@/components/ui/sheet";
import type { Release } from "@/lib/latest-release";
export type NavIconName =
	| "bot"
	| "check-square"
	| "monitor"
	| "heart-pulse"
	| "workflow"
	| "coins"
	| "layers";

export interface MenuItem {
	title: string;
	url: string;
	description?: string;
	icon?: React.ReactNode;
	iconName?: NavIconName;
	items?: MenuItem[];
}

const NAV_ICONS: Record<NavIconName, React.ReactNode> = {
	bot: <Bot className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />,
	"check-square": (
		<CheckSquare
			className="mt-0.5 size-4 shrink-0 text-brand"
			aria-hidden="true"
		/>
	),
	monitor: (
		<Monitor className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
	),
	"heart-pulse": (
		<HeartPulse
			className="mt-0.5 size-4 shrink-0 text-brand"
			aria-hidden="true"
		/>
	),
	workflow: (
		<Workflow
			className="mt-0.5 size-4 shrink-0 text-brand"
			aria-hidden="true"
		/>
	),
	coins: (
		<Coins className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
	),
	layers: (
		<Layers
			className="mt-0.5 size-4 shrink-0 text-muted-foreground"
			aria-hidden="true"
		/>
	),
};

interface Navbar1Props {
	className?: string;
	logo?: {
		url: string;
		src?: string;
		alt?: string;
		title: string;
		className?: string;
	};
	menu?: MenuItem[];
	auth?: {
		login: {
			title: string;
			url: string;
		};
		signup: {
			title: string;
			url: string;
		};
	};
	release?: Release | null;
}

const ReleaseTag = ({ release }: { release: Release }) => (
	<a
		href={release.url}
		title={`Latest release, ${release.released}`}
		className="flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 font-mono text-xs whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground"
	>
		<span className="font-medium text-foreground">{`v${release.version}`}</span>
		<span aria-hidden="true">·</span>
		<time dateTime={release.releasedIso}>{release.released}</time>
	</a>
);

const Navbar1 = ({
	logo = {
		url: "https://www.shadcnblocks.com",
		src: "https://deifkwefumgah.cloudfront.net/shadcnblocks/block/logos/shadcnblockscom-icon.svg",
		alt: "logo",
		title: "Shadcnblocks.com",
	},
	menu = [
		{ title: "Home", url: "#" },
		{
			title: "Products",
			url: "#",
			items: [
				{
					title: "Blog",
					description: "The latest industry news, updates, and info",
					icon: <Book className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Company",
					description: "Our mission is to innovate and empower the world",
					icon: <Trees className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Careers",
					description: "Browse job listing and discover our workspace",
					icon: <Sunset className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Support",
					description:
						"Get in touch with our support team or visit our community forums",
					icon: <Zap className="size-5 shrink-0" />,
					url: "#",
				},
			],
		},
		{
			title: "Resources",
			url: "#",
			items: [
				{
					title: "Help Center",
					description: "Get all the answers you need right here",
					icon: <Zap className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Contact Us",
					description: "We are here to help you with any questions you have",
					icon: <Sunset className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Status",
					description: "Check the current status of our services and APIs",
					icon: <Trees className="size-5 shrink-0" />,
					url: "#",
				},
				{
					title: "Terms of Service",
					description: "Our terms and conditions for using our services",
					icon: <Book className="size-5 shrink-0" />,
					url: "#",
				},
			],
		},
		{
			title: "Pricing",
			url: "#",
		},
		{
			title: "Blog",
			url: "#",
		},
	],
	auth = {
		login: { title: "Login", url: "#" },
		signup: { title: "Sign up", url: "#" },
	},
	release = null,
	className,
}: Navbar1Props) => {
	return (
		<header
			className={cn(
				"sticky top-0 z-40 border-b border-border/80 bg-background/90 py-3 backdrop-blur-md",
				className,
			)}
		>
			<div className="container mx-auto px-6">
				{/* Desktop Menu */}
				<nav className="hidden items-center justify-between lg:flex">
					<div className="flex items-center gap-6">
						{/* Logo */}
						<a href={logo.url} className="flex shrink-0 items-center gap-2.5">
							{logo.src && (
								<img
									src={logo.src}
									className="size-6 shrink-0 rounded-md"
									alt={logo.alt ?? logo.title}
								/>
							)}
							<span className="shrink-0 text-xl font-bold tracking-tight whitespace-nowrap">
								{logo.title}
							</span>
						</a>
						<ul className="flex min-w-0 items-center gap-1">
							{menu.map((item) => renderMenuItem(item))}
						</ul>
					</div>
					<div className="flex items-center gap-2">
						{release && <ReleaseTag release={release} />}
						<Button asChild variant="outline" size="sm">
							<a href={auth.login.url}>{auth.login.title}</a>
						</Button>
						<Button asChild size="sm">
							<a href={auth.signup.url}>{auth.signup.title}</a>
						</Button>
					</div>
				</nav>

				{/* Mobile Menu */}
				<div className="block lg:hidden">
					<div className="flex items-center justify-between">
						{/* Logo */}
						<a href={logo.url} className="flex items-center gap-2">
							{logo.src && (
								<img
									src={logo.src}
									className="size-6 rounded-md"
									alt={logo.alt ?? logo.title}
								/>
							)}
							<span className="text-xl font-bold tracking-tight whitespace-nowrap">
								{logo.title}
							</span>
						</a>
						<Sheet>
							<SheetTrigger asChild>
								<Button
									variant="outline"
									size="icon"
									aria-label="Open navigation menu"
								>
									<Menu className="size-4" />
								</Button>
							</SheetTrigger>
							<SheetContent className="overflow-y-auto">
								<SheetHeader>
									<SheetTitle>
										<a href={logo.url} className="flex items-center gap-2">
											{logo.src && (
												<img
													src={logo.src}
													className="max-h-8"
													alt={logo.alt ?? logo.title}
												/>
											)}
											<span className="text-xl font-bold whitespace-nowrap">
												{logo.title}
											</span>
										</a>
									</SheetTitle>
								</SheetHeader>
								<div className="flex flex-col gap-6 p-4">
									<Accordion
										type="multiple"
										className="flex w-full flex-col gap-4"
									>
										{menu.map((item) => renderMobileMenuItem(item))}
									</Accordion>

									<div className="flex flex-col gap-3">
										<Button asChild variant="outline">
											<a href={auth.login.url}>{auth.login.title}</a>
										</Button>
										<Button asChild>
											<a href={auth.signup.url}>{auth.signup.title}</a>
										</Button>
										{release && (
											<span className="self-center">
												<ReleaseTag release={release} />
											</span>
										)}
									</div>
								</div>
							</SheetContent>
						</Sheet>
					</div>
				</div>
			</div>
		</header>
	);
};

const renderMenuItem = (item: MenuItem) => {
	if (item.items) {
		const isEvenMultiColumn =
			item.items.length >= 4 && item.items.length % 2 === 0;
		const hasFooterSummary =
			!isEvenMultiColumn &&
			item.items.length >= 5 &&
			item.items[item.items.length - 1]?.url === item.url;
		const primaryItems = hasFooterSummary
			? item.items.slice(0, -1)
			: item.items;
		const footerItem = hasFooterSummary
			? item.items[item.items.length - 1]
			: undefined;

		return (
			<li key={item.title} className="group relative">
				<a
					href={item.url}
					className="inline-flex h-9 w-max items-center justify-center gap-1 rounded-md px-3.5 py-2 text-sm font-medium transition-colors hover:bg-muted hover:text-accent-foreground"
				>
					<span>{item.title}</span>
					<ChevronDown
						className="size-3.5 text-muted-foreground transition-transform duration-150 group-focus-within:rotate-180 group-hover:rotate-180"
						aria-hidden="true"
					/>
				</a>
				<div className="invisible absolute top-full left-0 z-50 pt-2 opacity-0 transition-opacity group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
					<div
						className={cn(
							"rounded-xl border border-border bg-popover p-2.5 text-popover-foreground shadow-xl",
							primaryItems.length >= 4 ? "w-[38rem]" : "w-[23rem]",
						)}
					>
						<div
							className={cn(
								"grid gap-1",
								primaryItems.length >= 4 ? "grid-cols-2" : "grid-cols-1",
							)}
						>
							{primaryItems.map((subItem) => (
								<SubMenuLink
									key={subItem.title}
									item={subItem}
									emphasized={isEvenMultiColumn && subItem.url === item.url}
								/>
							))}
						</div>
						{footerItem && (
							<div className="mt-2 border-t border-border pt-2">
								<a
									href={footerItem.url}
									className="flex items-center justify-between rounded-lg bg-muted/50 px-3.5 py-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
								>
									<span className="flex items-center gap-2">
										<span className="font-semibold">{footerItem.title}</span>
										{footerItem.description && (
											<span className="text-muted-foreground">
												· {footerItem.description}
											</span>
										)}
									</span>
									<ArrowRight
										className="size-3.5 shrink-0 text-brand"
										aria-hidden="true"
									/>
								</a>
							</div>
						)}
					</div>
				</div>
			</li>
		);
	}

	return (
		<li key={item.title}>
			<a
				href={item.url}
				className="group inline-flex h-9 w-max items-center justify-center rounded-md px-3.5 py-2 text-sm font-medium transition-colors hover:bg-muted hover:text-accent-foreground"
			>
				{item.title}
			</a>
		</li>
	);
};

const renderMobileMenuItem = (item: MenuItem) => {
	if (item.items) {
		return (
			<AccordionItem key={item.title} value={item.title} className="border-b-0">
				<AccordionTrigger className="text-md py-0 font-semibold hover:no-underline">
					{item.title}
				</AccordionTrigger>
				<AccordionContent className="mt-2">
					{item.items.map((subItem) => (
						<SubMenuLink key={subItem.title} item={subItem} />
					))}
				</AccordionContent>
			</AccordionItem>
		);
	}

	return (
		<a key={item.title} href={item.url} className="text-md font-semibold">
			{item.title}
		</a>
	);
};

const SubMenuLink = ({
	item,
	emphasized = false,
}: {
	item: MenuItem;
	emphasized?: boolean;
}) => {
	const resolvedIcon =
		item.icon ?? (item.iconName ? NAV_ICONS[item.iconName] : null);
	return (
		<a
			className={cn(
				"flex flex-row items-start gap-3.5 rounded-lg p-3 leading-none no-underline transition-colors outline-none select-none hover:bg-muted hover:text-accent-foreground",
				emphasized && "border border-dashed border-border bg-muted/40",
			)}
			href={item.url}
		>
			{resolvedIcon && <div className="text-foreground">{resolvedIcon}</div>}
			<div className="space-y-1">
				<div className="flex items-center gap-1.5 text-sm font-semibold">
					<span>{item.title}</span>
					{emphasized && (
						<ArrowRight
							className="size-3.5 shrink-0 text-brand"
							aria-hidden="true"
						/>
					)}
				</div>
				{item.description && (
					<p className="text-xs leading-relaxed text-muted-foreground">
						{item.description}
					</p>
				)}
			</div>
		</a>
	);
};

export { Navbar1 };
