<script lang="ts">
	import Layout from '#lib/components/ui/Layout.svelte';
	import { isAppFeatureReleased } from '#lib/features/appFeatures.ts';
	import { PLAN_PRICES, SENSOR_PRICING } from '#lib/billing/pricing.ts';

	const plans = [
		{
			name: 'Small',
			price: `$${PLAN_PRICES.starter}/mo`,
			target: 'Lean team launch',
			description: 'Built for focused teams getting live quickly.',
			items: [
				'Up to 20 employees',
				'Core scheduling, todo, and lists',
				isAppFeatureReleased('temps') ? 'Temperature monitoring available separately' : 'Temperature monitoring: Coming soon'
			]
		},
		{
			name: 'Medium',
			price: `$${PLAN_PRICES.growth}/mo`,
			target: 'Growing operations',
			description: 'For active teams needing stronger control tooling.',
			recommended: true,
			items: [
				'Up to 75 users',
				'Advanced admin and editor controls',
				isAppFeatureReleased('temps') ? 'Temperature monitoring available separately' : 'Temperature monitoring: Coming soon'
			]
		},
		{
			name: 'Large',
			price: `$${PLAN_PRICES.enterprise}/mo`,
			target: 'Scaled service teams',
			description: 'For high-capacity teams running full platform coverage.',
			items: [
				'Up to 250 employees',
				'Full platform + multi-team scale',
				isAppFeatureReleased('temps') ? 'Temperature monitoring available separately' : 'Temperature monitoring: Coming soon'
			]
		}
	];

	const comparisons = [
		{
			label: 'Users',
			starter: 'Up to 20',
			growth: 'Up to 75',
			enterprise: 'Up to 250'
		},
		{
			label: 'Schedule Builder',
			starter: 'Yes',
			growth: 'Yes',
			enterprise: 'Yes'
		},
		{
			label: 'Role + Department Controls',
			starter: 'Core',
			growth: 'Advanced',
			enterprise: 'Full'
		},
		{
			label: 'Temperature Sensors',
			starter: isAppFeatureReleased('temps') ? 'Add-on' : 'Coming soon',
			growth: isAppFeatureReleased('temps') ? 'Add-on' : 'Coming soon',
			enterprise: isAppFeatureReleased('temps') ? 'Add-on' : 'Coming soon'
		}
	];

	const includedModules = [
		'Schedule builder and employee my-schedule views',
		'Prep lists, checklists, inventory, and orders',
		'Recipes, document library, and SOP pages',
		'Todo assignments, whiteboard, and announcements',
		...(isAppFeatureReleased('temps') ? ['Monitoring dashboards with the sensor add-on'] : [])
	];

	const launchNotes = [
		'No long setup cycles: launch core workflows quickly.',
		'Pricing is aligned to frontline usage, not office-only seats.',
		'Start small and scale up as teams and locations grow.'
	];
</script>

<Layout>
	<section class="head" data-reveal style="--reveal-delay: 40ms;">
		<p class="eyebrow">Pricing</p>
		<h1>Straightforward pricing for active kitchen teams.</h1>
		<p>
			Choose a monthly plan by team size. Temperature monitoring {isAppFeatureReleased('temps') ? 'is available separately' : 'is coming soon'}.
		</p>
		<div class="head-actions">
			<a href="/register#onboarding-slideshow" class="btn btn-primary">Get Started</a>
			<a href="/features" class="btn">See Features</a>
		</div>
	</section>

	<section class="pricing-band" data-reveal>
		<figure class="pricing-media">
			<img
				src="/marketing/app/scheduling-builder.png"
				alt="Schedule builder interface in active use"
				loading="lazy"
			/>
		</figure>
		<div class="pricing-copy">
			<h2>From first launch to scaled operations</h2>
			<p>Plans cover the same core product, then expand with user capacity and management depth.</p>
			<ul>
				{#each launchNotes as note}
					<li>{note}</li>
				{/each}
			</ul>
		</div>
	</section>

	<section class="plans" data-reveal>
		{#each plans as plan}
			<article class="plan" class:recommended={plan.recommended}>
				{#if plan.recommended}
					<p class="recommended-tag">Most Popular</p>
				{/if}
				<h2>{plan.name}</h2>
				<p class="price">{plan.price}</p>
				<p class="target">{plan.target}</p>
				<p class="description">{plan.description}</p>
				<ul>
					{#each plan.items as item}
						<li>{item}</li>
					{/each}
				</ul>
				<a href="/register#onboarding-slideshow" class="plan-btn">Choose {plan.name}</a>
			</article>
		{/each}
	</section>

	<section class="sensor-plan" data-reveal>
		<div>
			<p class="eyebrow">Temperature Monitoring</p>
			<h2>{isAppFeatureReleased('temps') ? `$${SENSOR_PRICING.baseMonthly}/month` : 'Coming Soon'}</h2>
		</div>
		<p>
			{#if isAppFeatureReleased('temps')}
				Includes up to {SENSOR_PRICING.includedSensors} sensors. Each additional sensor is ${SENSOR_PRICING.additionalSensorMonthly}/month.
				Supported quantities depend on the approved equipment and service configuration. Sensor hardware is separate.
			{:else}
				Temperature monitoring is coming soon and undergoing regulatory testing.
			{/if}
		</p>
	</section>

	<section class="module-strip" data-reveal>
		<header class="section-head">
			<p class="eyebrow">Included In Every Plan</p>
			<h2>Core modules included in every workspace</h2>
		</header>
		<ul class="module-list">
			{#each includedModules as module}
				<li>{module}</li>
			{/each}
		</ul>
	</section>

	<section class="compare" data-reveal>
		<header class="section-head">
			<p class="eyebrow">Compare Plans</p>
			<h2>Quick plan breakdown</h2>
		</header>
		<div class="table-shell">
			<table>
				<thead>
					<tr>
						<th>Feature</th>
						<th>Small</th>
						<th>Medium</th>
						<th>Large</th>
					</tr>
				</thead>
				<tbody>
					{#each comparisons as row}
						<tr>
							<td>{row.label}</td>
							<td>{row.starter}</td>
							<td>{row.growth}</td>
							<td>{row.enterprise}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</section>

	<section class="cta" data-reveal>
		<a href="/register#onboarding-slideshow" class="btn btn-primary">Register Business</a>
		<a href="/login" class="btn btn-ghost">Sign In</a>
		<a href="/how-it-works" class="btn btn-ghost">How It Works</a>
	</section>
	<p class="price-note">
		Prices are in U.S. dollars. Taxes and localized store pricing may apply. Subscriptions renew
		monthly until canceled.
	</p>
</Layout>

<style>
	:global(body) {
		background: #ffffff;
		background-image: none;
	}

	:global(body::before) {
		display: none;
	}

	:global(.app-content.marketing-content) {
		color: #111214;
		background: #ffffff;
	}

	.head {
		display: grid;
		gap: 0.45rem;
		padding-bottom: 0.95rem;
		border-bottom: 1px solid rgba(17, 18, 20, 0.14);
	}

	.eyebrow {
		margin: 0;
		font-size: 0.76rem;
		letter-spacing: 0.18em;
		text-transform: uppercase;
		color: rgba(17, 18, 20, 0.58);
	}

	h1 {
		margin: 0;
		font-family: Georgia, 'Times New Roman', serif;
		font-size: clamp(1.65rem, 4vw, 2.65rem);
		font-weight: 400;
		line-height: 1.1;
		letter-spacing: -0.045em;
		color: #111214;
	}

	.head p {
		margin: 0;
		color: rgba(17, 18, 20, 0.64);
		max-width: 66ch;
		line-height: 1.5;
	}

	.head-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	.btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		text-decoration: none;
		border: 0;
		border-bottom: 1px solid rgba(17, 18, 20, 0.22);
		background: transparent;
		color: #111214;
		border-radius: 0;
		padding: 0.28rem 0.12rem;
		font-weight: var(--weight-semibold);
		letter-spacing: 0.06em;
		text-transform: uppercase;
		font-size: 0.78rem;
		transition:
			border-color 140ms ease,
			color 140ms ease;
	}

	.btn:hover {
		border-bottom-color: #111214;
		color: #111214;
	}

	.btn-primary {
		border-bottom-color: #111214;
		color: #111214;
	}

	.btn-ghost {
		background: transparent;
		color: #111214;
		border: 0;
		border-bottom: 1px solid rgba(17, 18, 20, 0.22);
	}

	.pricing-band {
		margin-top: 0.95rem;
		display: grid;
		grid-template-columns: minmax(0, 0.92fr) minmax(0, 1.08fr);
		gap: clamp(1rem, 3vw, 2rem);
		align-items: stretch;
		padding-block: 0.95rem;
		border-bottom: 1px solid rgba(17, 18, 20, 0.14);
	}

	.pricing-media {
		margin: 0;
		border-radius: 0;
		overflow: hidden;
		border: 1px solid rgba(17, 18, 20, 0.12);
		background: #ffffff;
		max-height: 270px;
	}

	.pricing-media img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
		object-position: center;
		filter: grayscale(0.12) saturate(0.72) contrast(1.1) brightness(1.03);
	}

	.pricing-copy {
		display: grid;
		gap: 0.42rem;
		align-content: center;
	}

	h2 {
		margin: 0;
		font-family: Georgia, 'Times New Roman', serif;
		font-size: clamp(1.2rem, 3vw, 1.85rem);
		font-weight: 400;
		letter-spacing: -0.04em;
		color: #111214;
	}

	.pricing-copy p {
		margin: 0;
		color: rgba(17, 18, 20, 0.64);
		line-height: 1.5;
	}

	ul {
		margin: 0.26rem 0 0;
		padding-left: 1rem;
		display: grid;
		gap: 0.28rem;
		color: rgba(17, 18, 20, 0.64);
	}

	.plans,
	.sensor-plan,
	.module-strip,
	.compare,
	.cta {
		margin-top: 1rem;
	}

	.plans {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 0;
		border: 1px solid rgba(17, 18, 20, 0.14);
		border-radius: 0;
		overflow: visible;
		background: #ffffff;
	}

	.plan {
		padding: clamp(0.95rem, 2.4vw, 1.25rem);
		background: #ffffff;
		display: grid;
		gap: 0.1rem;
		border-right: 1px solid rgba(17, 18, 20, 0.12);
	}

	.plan:last-child {
		border-right: 0;
	}

	.plan.recommended {
		background: #f8f4ec;
		box-shadow: none;
	}

	.recommended-tag {
		margin: 0;
		font-size: 0.7rem;
		text-transform: uppercase;
		letter-spacing: 0.16em;
		color: #111214;
		font-weight: var(--weight-semibold);
	}

	.price {
		margin: 0.24rem 0 0;
		font-family: Georgia, 'Times New Roman', serif;
		font-size: 1.45rem;
		font-weight: 400;
		color: #111214;
	}

	.target {
		margin: 0.2rem 0 0;
		font-size: 0.84rem;
		color: rgba(17, 18, 20, 0.64);
	}

	.description {
		margin: 0.26rem 0 0;
		font-size: 0.79rem;
		line-height: 1.45;
		color: rgba(17, 18, 20, 0.64);
	}

	.plan-btn {
		margin-top: 0.7rem;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		text-decoration: none;
		width: fit-content;
		border: 0;
		border-bottom: 1px solid #111214;
		border-radius: 0;
		padding: 0.28rem 0.12rem;
		background: transparent;
		color: #111214;
		font-weight: var(--weight-semibold);
		font-size: 0.78rem;
		letter-spacing: 0.06em;
		text-transform: uppercase;
	}

	.sensor-plan {
		display: grid;
		grid-template-columns: minmax(0, 0.7fr) minmax(0, 1.3fr);
		gap: 1rem;
		align-items: end;
		padding: 1rem 0;
		border-top: 1px solid rgba(17, 18, 20, 0.14);
		border-bottom: 1px solid rgba(17, 18, 20, 0.14);
	}

	.sensor-plan p,
	.price-note {
		margin: 0;
		color: rgba(17, 18, 20, 0.64);
		line-height: 1.5;
	}

	.price-note {
		margin-top: 0.9rem;
		font-size: 0.76rem;
	}

	.section-head {
		display: grid;
		gap: 0.3rem;
	}

	.module-list {
		margin-top: 0.62rem;
		columns: 2;
		column-gap: 1.4rem;
	}

	.module-list li {
		break-inside: avoid;
		margin-bottom: 0.42rem;
	}

	.table-shell {
		margin-top: 0.62rem;
		overflow-x: auto;
		border-top: 1px solid rgba(17, 18, 20, 0.14);
	}

	table {
		width: 100%;
		border-collapse: collapse;
		min-width: 620px;
	}

	th,
	td {
		text-align: left;
		padding: 0.62rem 0.7rem;
		border-bottom: 1px solid rgba(17, 18, 20, 0.12);
		font-size: 0.82rem;
		color: rgba(17, 18, 20, 0.72);
	}

	th {
		font-size: 0.75rem;
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: rgba(17, 18, 20, 0.58);
	}

	tr:last-child td {
		border-bottom: none;
	}

	.cta {
		display: flex;
		flex-wrap: wrap;
		gap: 0.55rem;
	}

	@media (max-width: 980px) {
		.pricing-band {
			grid-template-columns: 1fr;
		}

		.pricing-media {
			max-height: 230px;
		}
	}

	@media (max-width: 900px) {
		.plans,
		.module-list {
			columns: 1;
		}

		.plans {
			grid-template-columns: 1fr;
		}

		.plan {
			border-right: 0;
			border-bottom: 1px solid rgba(17, 18, 20, 0.12);
		}

		.plan:last-child {
			border-bottom: 0;
		}

		.pricing-media {
			max-height: 210px;
		}

		.sensor-plan {
			grid-template-columns: 1fr;
		}
	}
</style>
