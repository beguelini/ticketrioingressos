import {randomUUID} from 'node:crypto'
import {fail,text,rateLimit} from './security.mjs'
import {issueSession} from './auth.mjs'
import {operationalRecord} from './data.mjs'
import transferPickupTimes from '../../data/transfer-pickup-times.json' with {type:'json'}
export async function quote(db,lines,session) {
  if(!Array.isArray(lines)||!lines.length||lines.length>20)fail('invalid_cart')
  if(new Set(lines.map((l)=>l.variant_id)).size!==lines.length)fail('duplicate_variant')
  const items=[]
  for(const line of lines) {
    if(typeof line.variant_id!=='string'||!Number.isInteger(line.quantity)||line.quantity<1||line.quantity>20)fail('invalid_cart')
    const v=await db.collection('product_variants').findOne({id:line.variant_id},{session})
    const p=v?await db.collection('store_products').findOne({id:v.product_id,status:'published',sales_mode:'online'},{session}):null
    if(!p||!v.available||v.currency!=='BRL'||!Number.isSafeInteger(v.price_cents)||v.price_cents<=0||line.quantity<v.min_quantity||line.quantity>v.max_quantity||(v.stock_total-v.stock_reserved)<line.quantity)fail('unavailable_variant',409)
    if(p.kind==='transfer') {
      if(typeof line.service_date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(line.service_date)||typeof line.pickup_point!=='string'||line.pickup_point.length<2||line.pickup_point.length>200||!transferPickupTimes.includes(line.pickup_time))fail('transfer_selection_required')
      const date=await db.collection('event_dates').findOne({event_date:line.service_date,status:'published'},{session})
      if(!date)fail('invalid_service_date')
      const pickupPoints=p.attributes?.source_options?.find(option=>option.name==='embarque')?.options
      if(Array.isArray(pickupPoints)&&(!pickupPoints.includes(line.pickup_point)||/^(escolha|selecione)/i.test(line.pickup_point))) fail('invalid_pickup_point')
    }
    items.push({variant_id:v.id,product_id:p.id,product_name:p.name_pt,variant_name:v.name_pt,name:`${p.name_pt} · ${v.name_pt}`,quantity:line.quantity,unit_price_cents:v.price_cents,total_cents:line.quantity*v.price_cents,line_total_cents:line.quantity*v.price_cents,attributes:{...v.attributes,...(p.kind==='transfer'?{service_date:line.service_date,pickup_point:line.pickup_point,pickup_time:line.pickup_time}:{})}})
  }
  const total=items.reduce((s,i)=>s+i.total_cents,0)
  if(!Number.isSafeInteger(total)||total<=0)fail('invalid_total')
  return {items,total_cents:total,currency:'BRL'}
}
export async function expire(db,client,orderId) {
  const session=client.startSession()
  try {await session.withTransaction(async()=>{
    const expired=await db.collection('orders').find({status:'pending_payment',expires_at:{$lte:new Date().toISOString()},...(orderId?{id:orderId}:{})},{session}).limit(100).toArray()
    for(const order of expired) {
      const reservations=await db.collection('stock_reservations').find({order_id:order.id,status:'reserved'},{session}).toArray()
      for(const r of reservations)await db.collection('product_variants').updateOne({id:r.variant_id},{$inc:{stock_reserved:-r.quantity}},{session})
      await db.collection('stock_reservations').updateMany({order_id:order.id,status:'reserved'},{$set:{status:'released'}},{session})
      await db.collection('orders').updateOne({id:order.id,status:'pending_payment'},{$set:{status:'expired'}},{session})
    }
  })}finally{await session.endSession()}
}
export async function checkout(db,client,who,input,baseUrl,req,res) {
  if(!process.env.PAGARME_SECRET_KEY||!process.env.PAGARME_ACCOUNT_ID)fail('checkout_unavailable',503)
  if(typeof input.request_key!=='string'||!/^[0-9a-f-]{36}$/i.test(input.request_key))fail('invalid_request_key')
  const enabled=await db.collection('store_settings').findOne({key:'commerce_enabled'})
  if(enabled?.value!==true)fail('commerce_disabled',409)
  const contact={full_name:text(input.contact?.name,3,120),phone:text(input.contact?.phone,10,25).replace(/\D/g,'')}
  if(!/^\d{10,15}$/.test(contact.phone))fail('invalid_contact')
  if(!who.user)await rateLimit(db,`guest-checkout:${req.headers['x-forwarded-for']?.split(',')[0]??req.socket?.remoteAddress??'unknown'}`,5,3600)
  const guest=!who.user?{id:randomUUID(),email:`guest-${randomUUID()}@ticketrio.invalid`,is_guest:true,created_at:new Date().toISOString()}:null
  const buyer=who.user??guest
  await expire(db,client)
  let order
  const session=client.startSession()
  try{await session.withTransaction(async()=>{
    order=await db.collection('orders').findOne({customer_id:buyer.id,request_key:input.request_key},{session})
    if(order)return
    const terms=await db.collection('store_pages').findOne({slug:'termos-de-compra',status:'published',approval_status:'approved',version:input.terms_version},{session})
    if(!terms)fail('terms_not_accepted',409)
    const priced=await quote(db,input.lines,session)
    if(guest)await db.collection('users').insertOne(guest,{session})
    const id=randomUUID(),now=new Date().toISOString(),expires=new Date(Date.now()+1800000).toISOString()
    for(const item of priced.items) {
      const saved=await db.collection('product_variants').updateOne({id:item.variant_id,available:true,price_cents:item.unit_price_cents,$expr:{$gte:[{$subtract:['$stock_total','$stock_reserved']},item.quantity]}},{$inc:{stock_reserved:item.quantity}},{session})
      if(saved.modifiedCount!==1)fail('unavailable_variant',409)
      await db.collection('order_items').insertOne({id:randomUUID(),order_id:id,...item},{session})
      await db.collection('stock_reservations').insertOne({id:randomUUID(),order_id:id,variant_id:item.variant_id,quantity:item.quantity,status:'reserved',expires_at:expires},{session})
    }
    order={id,customer_id:buyer.id,customer_snapshot:contact,request_key:input.request_key,order_number:Date.now(),status:'pending_payment',payment_status:'pending',delivery_status:'awaiting_supplier',total_cents:priced.total_cents,currency:'BRL',terms_version:terms.version,created_at:now,expires_at:expires}
    await db.collection('orders').insertOne(order,{session})
  })}finally{await session.endSession()}
  if(guest)await issueSession(db,res,guest)
  if(order.status!=='pending_payment'||order.expires_at<=new Date().toISOString())fail('order_unavailable',409)
  if(order.pagarme_checkout_url)return {order_id:order.id,checkout_url:order.pagarme_checkout_url}
  const items=await db.collection('order_items').find({order_id:order.id}).toArray()
  const response=await fetch('https://api.pagar.me/core/v5/paymentlinks',{method:'POST',headers:{Authorization:`Basic ${Buffer.from(`${process.env.PAGARME_SECRET_KEY}:`).toString('base64')}`,'Content-Type':'application/json','Idempotency-Key':`ticket-rio-${order.id}`},body:JSON.stringify({type:'order',name:`Ticket Rio #${order.order_number}`,order_code:order.id,expires_at:order.expires_at,max_paid_sessions:1,max_sessions:1,cart_settings:{items:items.map((i)=>({name:`${i.product_name} · ${i.variant_name}`.slice(0,180),amount:i.unit_price_cents,default_quantity:i.quantity}))},payment_settings:{accepted_payment_methods:['credit_card','pix'],credit_card_settings:{operation_type:'auth_and_capture',installments:Array.from({length:Math.min(12,Math.max(1,Math.floor(order.total_cents/1000)))},(_,i)=>({number:i+1,total:order.total_cents}))},pix_settings:{expires_in:1800}},flow_settings:{success_url:`${baseUrl}/pedidos/${order.id}`}}),signal:AbortSignal.timeout(15000)})
  if(!response.ok)fail('provider_unavailable',503)
  const link=await response.json()
  if(typeof link.id!=='string'||!/^https:\/\/payment-link(?:-v3)?\.pagar\.me\/pl_[A-Za-z0-9]+$/.test(link.url??''))fail('invalid_checkout_url',503)
  await db.collection('orders').updateOne({id:order.id},{$set:{pagarme_link_id:link.id,pagarme_checkout_url:link.url}})
  return {order_id:order.id,checkout_url:link.url}
}
async function pagarmeGet(path) {
  if(!process.env.PAGARME_SECRET_KEY||!process.env.PAGARME_ACCOUNT_ID) fail('Integração com a Pagar.me indisponível.',503)
  const response=await fetch(`https://api.pagar.me/core/v5${path}`,{
    headers:{Authorization:`Basic ${Buffer.from(`${process.env.PAGARME_SECRET_KEY}:`).toString('base64')}`},
    signal:AbortSignal.timeout(12000),
  })
  if(!response.ok) fail('Não foi possível consultar a Pagar.me.',503)
  return response.json()
}

export async function reconcilePayment(db,client,orderId) {
  const order=await db.collection('orders').findOne({id:orderId,...operationalRecord})
  if(!order?.pagarme_link_id) fail('Pedido sem link da Pagar.me.',404)
  let providerId=order.pagarme_order_id
  let verified
  if(!providerId) {
    const providerOrders=await pagarmeGet(`/orders?code=${encodeURIComponent(order.id)}&size=10`)
    if(!Array.isArray(providerOrders.data)) fail('A Pagar.me retornou uma resposta inesperada.',503)
    const matches=providerOrders.data.filter(candidate=>candidate.code===order.id)
    if(!matches.length) return {found:false}
    if(Number(providerOrders.paging?.total)>matches.length || matches.some(candidate=>!/^or_[A-Za-z0-9]+$/.test(candidate.id))) {
      fail('Não foi possível identificar uma transação da Pagar.me para este pedido.',409)
    }
    if(matches.length===1) {
      providerId=matches[0].id
    } else {
      const candidates=await Promise.all(matches.map(candidate=>pagarmeGet(`/orders/${candidate.id}`)))
      const paid=candidates.filter(candidate=>candidate.status==='paid')
      const consistent=candidates.every((candidate,index)=>candidate.id===matches[index].id&&candidate.code===order.id)
      if(!consistent||paid.length!==1) fail('O pedido tem múltiplas transações e precisa de conferência financeira.',409)
      verified=paid[0]
      providerId=verified.id
    }
  }
  if(!/^or_[A-Za-z0-9]+$/.test(providerId)) fail('Referência de pagamento inválida.',409)
  verified??=await pagarmeGet(`/orders/${providerId}`)
  await expire(db,client,order.id)
  return applyPayment(db,client,providerId,verified,order.id)
}

export async function webhook(db,client,event) {
  if(!process.env.PAGARME_SECRET_KEY||!process.env.PAGARME_ACCOUNT_ID)fail('unavailable',503)
  if(event.account?.id!==process.env.PAGARME_ACCOUNT_ID||!/^hook_[A-Za-z0-9]+$/.test(event.id??''))fail('invalid_event')
  const providerId=event.data?.order?.id??event.data?.charge?.order?.id??event.data?.id
  if(!/^or_[A-Za-z0-9]+$/.test(providerId??''))return {ignored:true}
  const verified=await pagarmeGet(`/orders/${providerId}`)
  await applyPayment(db,client,providerId,verified,verified.code,event)
  return {ok:true}
}

async function applyPayment(db,client,providerId,verified,orderId,event) {
  const charge=verified.charges?.find(c=>c.status==='paid')??verified.charges?.find(c=>c.status==='refunded')??verified.charges?.[0]
  const amount=verified.amount??verified.items?.reduce((sum,i)=>sum+i.amount*i.quantity,0)
  if(verified.id!==providerId||verified.code!==orderId||verified.currency!=='BRL'||!Number.isSafeInteger(amount)||amount<=0||(charge && charge.amount!==amount)) {
    fail('O valor, a moeda ou a referência da Pagar.me diverge do pedido.',409)
  }
  const status=charge?.status==='refunded'?'refunded':verified.status==='paid'&&charge?.status==='paid'?'approved':['failed','canceled'].includes(verified.status)?'failed':'pending'
  if(status==='approved' && charge.paid_amount!=null && charge.paid_amount!==amount) fail('A cobrança foi paga parcialmente.',409)
  const session=client.startSession()
  try{return await session.withTransaction(async()=>{
    const order=await db.collection('orders').findOne({id:orderId,...operationalRecord},{session})
    if(!order||!order.pagarme_link_id||order.total_cents!==amount||order.pagarme_order_id&&order.pagarme_order_id!==providerId) {
      fail('A transação da Pagar.me não corresponde ao pedido.',409)
    }
    const current={found:true,payment_status:order.payment_status,status:order.status}
    if(event) {
      if(await db.collection('webhook_events').findOne({external_event_id:event.id},{session}))return current
      await db.collection('webhook_events').insertOne({id:randomUUID(),external_event_id:event.id,event_type:event.type,order_id:order.id,created_at:new Date().toISOString()},{session})
    }
    if(status==='pending'||order.payment_status==='refunded'||order.payment_status==='approved'&&status!=='refunded')return current
    const reservations=await db.collection('stock_reservations').find({order_id:order.id,status:'reserved'},{session}).toArray()
    const late=status==='approved'&&reservations.length===0
    for(const r of reservations)await db.collection('product_variants').updateOne({id:r.variant_id},{$inc:{stock_reserved:-r.quantity,...(status==='approved'?{stock_total:-r.quantity}:{})}},{session})
    await db.collection('stock_reservations').updateMany({order_id:order.id,status:'reserved'},{$set:{status:status==='approved'?'consumed':'released'}},{session})
    const customer=verified.customer??{},address=customer.address??charge?.last_transaction?.billing_address??{}
    const optional=(v,max=240)=>typeof v==='string'&&v.trim()?v.trim().slice(0,max):undefined
    const customerSnapshot={...order.customer_snapshot,...Object.fromEntries(Object.entries({full_name:optional(customer.name),email:optional(customer.email),document_type:optional(customer.document_type,20),document_number:optional(customer.document,40)}).filter(([,v])=>v!==undefined))}
    if(address.line_1||address.zip_code)customerSnapshot.address=Object.fromEntries(Object.entries({street:optional(address.line_1),complement:optional(address.line_2),city:optional(address.city),state:optional(address.state,40),postal_code:optional(address.zip_code,30),country:optional(address.country,10)}).filter(([,v])=>v!==undefined))
    const orderStatus=late?'payment_review':status==='approved'?'confirmed':status==='refunded'?'refunded':'cancelled'
    await db.collection('orders').updateOne({id:order.id},{$set:{customer_snapshot:customerSnapshot,payment_status:status,status:orderStatus,pagarme_order_id:providerId}},{session})
    await db.collection('payments').updateOne({order_id:order.id},{$set:{provider:'pagarme',reference:charge?.id??providerId,method:charge?.payment_method??'unknown',installments:charge?.last_transaction?.installments??1,provider_order_id:providerId,amount_cents:amount,status},$setOnInsert:{id:randomUUID(),created_at:new Date().toISOString()}},{upsert:true,session})
    if(status==='approved'&&!late) {
      const items=await db.collection('order_items').find({order_id:order.id},{session}).toArray()
      await createDeliveries(db,order.id,items,session)
    }
    return {found:true,payment_status:status,status:orderStatus}
  })}finally{await session.endSession()}
}

async function createDeliveries(db,orderId,items,session) {
  const created_at=new Date().toISOString()
  for(const item of items) {
    await db.collection('deliveries').insertOne({
      id:randomUUID(),order_id:orderId,order_item_id:item.id,status:'awaiting_supplier',created_at,
    },{session})
  }
}

export async function confirmReviewedOrder(db,client,orderId,actor) {
  const session=client.startSession()
  try{return await session.withTransaction(async()=>{
    const orders=db.collection('orders')
    const order=await orders.findOne({id:orderId,...operationalRecord},{session})
    if(!order) fail('Pedido não encontrado.',404)
    if(order.status==='confirmed'&&order.payment_status==='approved') return {ok:true}
    if(order.status!=='payment_review'||order.payment_status!=='approved'||!order.pagarme_order_id) {
      fail('O pedido precisa de um pagamento aprovado pela Pagar.me.',409)
    }
    const payment=await db.collection('payments').findOne({
      order_id:order.id,provider:'pagarme',provider_order_id:order.pagarme_order_id,status:'approved',amount_cents:order.total_cents,
    },{session})
    if(!payment) fail('O pagamento aprovado não corresponde ao pedido.',409)
    const reservations=await db.collection('stock_reservations').countDocuments({order_id:order.id,status:'reserved'},{session})
    if(reservations) fail('O pedido ainda tem estoque reservado. Revise a reserva antes de confirmar.',409)
    const items=await db.collection('order_items').find({order_id:order.id,...operationalRecord},{session}).sort({variant_id:1}).toArray()
    if(!items.length||items.some(item=>!item.variant_id||!Number.isSafeInteger(item.quantity)||item.quantity<=0)) {
      fail('O pedido tem itens sem variante ou quantidade válida.',409)
    }
    const variants=db.collection('product_variants')
    for(const item of items) {
      const result=await variants.updateOne({
        id:item.variant_id,available:true,
        $expr:{$gte:[{$subtract:['$stock_total','$stock_reserved']},item.quantity]},
      },{$inc:{stock_total:-item.quantity}},{session})
      if(!result.matchedCount) fail('Estoque insuficiente ou indisponível para confirmar o pedido.',409)
    }
    const now=new Date().toISOString()
    await createDeliveries(db,order.id,items,session)
    await orders.updateOne({id:order.id},{$set:{status:'confirmed',delivery_status:'awaiting_supplier',updated_at:now}},{session})
    await db.collection('order_events').insertOne({
      id:randomUUID(),order_id:order.id,event_type:'late_payment_confirmed',
      note:'Estoque conferido e pedido confirmado.',actor,created_at:now,
    },{session})
    return {ok:true}
  })}finally{await session.endSession()}
}
