-- Apply after deploying the updated storefront. Run against the Ticket Rio schema only.
-- The rehearsal inserts preserve existing stock and prices if the statement is rerun.
do $ticket_rio$
declare
  category_id text;
  rehearsal_date date;
  rehearsal_slug text;
  rehearsal_sku text;
  rehearsal_label text;
  rehearsal_id text;
  variant_id text;
  stamp text := to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  transfer record;
  pickup_options jsonb;
  transfer_count integer := 0;
  added_points text[] := array[
    'Windsor Plaza Hotel Copacabana – Av. Princesa Isabel, 263',
    'Windsor Leme Hotel – Av. Atlântica, 656',
    'Windsor Palace Hotel – Rua Domingos Ferreira, 6',
    'Windsor Copa Hotel – Av. Nossa Senhora de Copacabana, 335',
    'Windsor Excelsior Hotel – Av. Atlântica, 1800',
    'Windsor Miramar Copacabana Hotel – Av. Atlântica, 3668',
    'Windsor Martinique Copacabana Hotel – Rua Sá Ferreira, 30',
    'Ipanema Tower – Rua Prudente de Morais, 1008',
    'Ritz Leblon Hotel – Av. Ataulfo de Paiva, 1280',
    'Windsor Barra Hotel – Av. Lúcio Costa, 2630',
    'Windsor Tower – Rua Martinho de Mesquita, 150',
    'Windsor Oceânico Hotel – Rua Martinho de Mesquita, 129',
    'Wyndham Rio Barra (antigo Sheraton Barra) – Av. Lúcio Costa, 3150',
    'Windsor Marapendi Hotel – Av. Lúcio Costa, 5400',
    'Riale Brisa Barra Hotel – Av. Lúcio Costa, 5700',
    'Lifestyle Laghetto Collection (LSH Hotel) – Av. Lúcio Costa, 2260',
    'Hotel Hilton Barra – Av. Embaixador Abelardo Bueno, 1430',
    'Windsor Florida Hotel – Rua Ferreira Viana, 81',
    'Yoo2 Rio de Janeiro, Tapestry Collection – Praia de Botafogo, 242'
  ];
begin
  select document->>'id' into strict category_id
  from ticketrio.store_categories
  where document->>'slug'='ensaio-tecnico' and document->>'status'='published';

  foreach rehearsal_date in array array[date '2027-01-30', date '2027-01-31'] loop
    rehearsal_slug := 'ensaio-tecnico-' || to_char(rehearsal_date, 'YYYY-MM-DD');
    rehearsal_sku := 'ENSAIO-' || to_char(rehearsal_date, 'YYYYMMDD');
    rehearsal_label := 'Ensaio Técnico na Sapucaí – ' || to_char(rehearsal_date, 'DD/MM/YYYY');
    select document->>'id' into rehearsal_id from ticketrio.store_products where document->>'slug'=rehearsal_slug;

    if rehearsal_id is null then
      rehearsal_id := gen_random_uuid()::text;
      insert into ticketrio.store_products (key_id, document) values (
        rehearsal_id, jsonb_build_object(
          'id',rehearsal_id,'_id',rehearsal_id,'sku',rehearsal_sku,'slug',rehearsal_slug,
          'name_pt',rehearsal_label,'name_en','Technical Rehearsal at Sapucaí – ' || to_char(rehearsal_date, 'DD/MM/YYYY'),
          'kind','ticket','category_id',category_id,'status','published','sales_mode','inquiry',
          'summary_pt','Acompanhe o Ensaio Técnico das escolas de samba na Marquês de Sapucaí.',
          'summary_en','Watch the samba schools rehearse at the Marquês de Sapucaí.',
          'description_pt','Data do ensaio: ' || to_char(rehearsal_date, 'DD/MM/YYYY') || '. Consulte a equipe para saber o valor, o horário e os detalhes de acesso.',
          'description_en','Rehearsal date: ' || to_char(rehearsal_date, 'DD/MM/YYYY') || '. Contact our team for pricing, times and access details.',
          'image_url','/images/ensaio-tecnico.jpg','gallery','[]'::jsonb,'featured',false,'sort_order',200,
          'attributes',jsonb_build_object('service_date',rehearsal_date),'created_at',stamp,'updated_at',stamp
        )
      );
    end if;

    if not exists (select 1 from ticketrio.product_variants where document->>'product_id'=rehearsal_id) then
      variant_id := gen_random_uuid()::text;
      insert into ticketrio.product_variants (key_id, document) values (
        variant_id, jsonb_build_object(
          'id',variant_id,'_id',variant_id,'sku',rehearsal_sku || '-V1','product_id',rehearsal_id,
          'name_pt','Ingresso por pessoa','name_en','Ticket per person','currency','BRL','price_cents',null,
          'stock_total',20,'stock_reserved',0,'available',false,'min_quantity',1,'max_quantity',20,
          'attributes',jsonb_build_object('service_date',rehearsal_date),'created_at',stamp,'updated_at',stamp
        )
      );
    end if;
  end loop;

  for transfer in
    select key_id, document
    from ticketrio.store_products
    where document->>'slug' in (
      'shuttle-sambodromo-carnaval-2027-ida-volta-guia-lado-impar',
      'shuttle-sambodromo-carnaval-2027-ida-volta-guia-lado-par'
    )
    order by key_id
    for update
  loop
    select jsonb_agg(
      case when option->>'name'='embarque' then jsonb_set(option, '{options}', (
        with existing as (
          select case
            when value ilike 'GRAND MERCURE RJ COPACABANA –%' then 'Grand Mercure Rio de Janeiro Copacabana – Rua Souza Lima, 48'
            when value ilike 'JANEIRO HOTEL –%' then 'Janeiro Hotel (antigo Marina All Suite) – Av. Delfim Moreira, 696'
            when value ilike 'VILAMAR COPACABANA –%' then 'Riale Vilamar Copacabana – Rua Bolívar, 75'
            when value ilike 'PORTO PIER MAUÁ –%' then 'Cais do Porto (Pier Mauá)'
            else value
          end as point
          from jsonb_array_elements_text(option->'options') as points(value)
        ),
        combined as (
          select point from existing
          union
          select point from unnest(added_points) as new_points(point)
          where not exists (
            select 1 from existing
            where lower(split_part(existing.point,' – ',1))=lower(split_part(new_points.point,' – ',1))
          )
        )
        select jsonb_agg(point order by (point ilike 'Escolha%') desc,lower(point)) from combined
      )) else option end order by position
    )
    into pickup_options
    from jsonb_array_elements(transfer.document#>'{attributes,source_options}') with ordinality as options(option, position);

    if pickup_options is null or not exists (
      select 1 from jsonb_array_elements(pickup_options) opt where opt->>'name'='embarque'
    ) then
      raise exception 'Lista de embarque ausente em um dos transfers 2027';
    end if;

    update ticketrio.store_products
    set document=jsonb_set(
      jsonb_set(document,'{attributes,source_options}',pickup_options),
      '{description_pt}',
      to_jsonb(regexp_replace(document->>'description_pt','Ida Sambódromo:[^\n]*',
        'Ida ao Sambódromo: escolha a saída das 18h ou das 20h e o hotel ou ponto de embarque. A equipe confirma a reserva e o local de encontro.'))
    ) || jsonb_build_object('updated_at',stamp)
    where key_id=transfer.key_id;

    transfer_count := transfer_count + 1;
  end loop;

  if transfer_count <> 2 then
    raise exception 'Esperados os dois transfers da Ticket Rio em 2027';
  end if;
end
$ticket_rio$;
